export * as ModelAvailability from "./model-availability.js"

import { ai, LLMClient } from "@opencode/ai/effect"
import type { IntegrationPool as IntegrationPoolSchema } from "@opencode/schema/integration-pool"
import { Model as ModelSchema } from "@opencode/schema/model"
import { Provider as ProviderSchema } from "@opencode/schema/provider"
import { SessionID } from "@opencode/schema/session-id"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Exit, Layer, Option, Schema } from "effect"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { llmClient } from "./effect/app-node-platform.js"
import { Integration } from "./integration.js"
import { IntegrationPool, type Lease } from "./integration/pool.js"
import { Model } from "./model.js"
import { ModelHealth, modelObservationKey, type StoredObservation } from "./model-health.js"
import { ModelResolver } from "./model-resolver.js"
import { Provider } from "./provider.js"
import { PublicConfig } from "./public-config.js"
import { PublicMode } from "./public-mode.js"
import { SessionUsage } from "./session/usage.js"

const DEFAULT_PROBE_TIMEOUT = "15 seconds"
const DEFAULT_PROBE_LIMIT = 30
const DEFAULT_PROBE_CONCURRENCY = 2

export class ModelUnavailableForSelectionError extends Schema.TaggedError<ModelUnavailableForSelectionError>()(
  "ModelAvailability.ModelNotFoundError",
  {
    providerID: Schema.String,
    modelID: Schema.String,
    message: Schema.String,
  },
) {}

export interface StatusQuery {
  readonly providerID?: ProviderSchema.ID
  readonly includeDisconnected?: boolean
  readonly types?: readonly ModelSchema.Type[]
}

export interface Interface {
  readonly statuses: (query?: StatusQuery) => Effect.Effect<ModelSchema.StatusSummary>
  readonly probe: (input?: ModelSchema.ProbePayload) => Effect.Effect<ModelSchema.ProbeResponse>
  readonly selectDefault: (input: {
    readonly providerID: ProviderSchema.ID
    readonly modelID: ModelSchema.ID
  }) => Effect.Effect<ModelSchema.StatusSummary, ModelUnavailableForSelectionError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelAvailability") {}

function modelMatchesScopedCooldown(scope: IntegrationPoolSchema.CooldownScope, model: ModelSchema.Info): boolean {
  if (scope.scopeType === "account") return true
  if (scope.scopeType !== "model") return false
  const idLower = model.id.toLowerCase()
  const wireLower = model.modelID.toLowerCase()
  return scope.scopeKey === `model:${idLower}` || scope.scopeKey === `model:${wireLower}`
}

function accountReadyForModel(
  account: IntegrationPoolSchema.AccountInfo,
  model: ModelSchema.Info,
  now: number,
): { readonly ready: boolean; readonly cooldownUntil: number | null; readonly reason?: string } {
  if (!account.enabled) {
    return { ready: false, cooldownUntil: null, reason: "Account disabled" }
  }
  if (account.status === "auth_error") {
    return { ready: false, cooldownUntil: null, reason: account.lastErrorMessage ?? "Authentication error" }
  }
  if (account.status === "quota_exceeded" && (!account.cooldownUntil || account.cooldownUntil > now)) {
    return {
      ready: false,
      cooldownUntil: account.cooldownUntil ?? null,
      reason: account.lastErrorMessage ?? "Quota exceeded",
    }
  }
  const accountCooldown = account.cooldownUntil !== null && account.cooldownUntil > now ? account.cooldownUntil : null
  const matchingScoped = (account.scopedCooldowns ?? [])
    .filter((s) => s.cooldownUntil > now && modelMatchesScopedCooldown(s, model))
    .sort((a, b) => a.cooldownUntil - b.cooldownUntil)
  const scopedCooldown = matchingScoped[0]?.cooldownUntil ?? null
  const effectiveCooldown =
    accountCooldown !== null && scopedCooldown !== null
      ? Math.max(accountCooldown, scopedCooldown)
      : (accountCooldown ?? scopedCooldown)
  if (effectiveCooldown !== null && effectiveCooldown > now) {
    return {
      ready: false,
      cooldownUntil: effectiveCooldown,
      reason: matchingScoped[0]?.message ?? account.lastErrorMessage ?? "Cooling down",
    }
  }
  if (account.status !== "ready" && account.status !== "busy") {
    return {
      ready: false,
      cooldownUntil: account.cooldownUntil,
      reason: account.lastErrorMessage ?? account.status,
    }
  }
  return { ready: true, cooldownUntil: null }
}

function isFreeModel(model: ModelSchema.Info): boolean {
  return model.cost.length === 0 || !model.cost.some((cost) => cost.input > 0 || cost.output > 0)
}

function resolveObservation(
  healthMap: ReadonlyMap<string, StoredObservation>,
  model: ModelSchema.Info,
): StoredObservation | undefined {
  const direct = healthMap.get(modelObservationKey(model.providerID, model.id))
  if (direct) return direct
  const baseID = model.experimental?.speed?.base ?? (model.modelID !== model.id ? model.modelID : undefined)
  if (!baseID) return undefined
  const baseObs = healthMap.get(modelObservationKey(model.providerID, baseID))
  if (baseObs && (baseObs.status === "deprecated" || baseObs.status === "unavailable")) {
    return baseObs
  }
  return undefined
}

function deriveStatusInfo(input: {
  readonly model: ModelSchema.Info
  readonly providerName: string
  readonly integrationID: string
  readonly connected: boolean
  readonly isPublic: boolean
  readonly poolSummary: IntegrationPoolSchema.IntegrationSummary | undefined
  readonly obs: StoredObservation | undefined
  readonly isDefault: boolean
  readonly isSmallDefault: boolean
  readonly now: number
}): ModelSchema.StatusInfo {
  const { model, providerName, integrationID, connected, isPublic, poolSummary, obs, isDefault, isSmallDefault, now } =
    input
  const poolAccounts = poolSummary?.accounts ?? []
  const enabledAccounts = poolAccounts.filter((a) => a.enabled)
  const accountStates = enabledAccounts.map((acc) => ({ acc, state: accountReadyForModel(acc, model, now) }))
  const readyStates = accountStates.filter((entry) => entry.state.ready)
  const readyAccounts = isPublic ? (connected ? 1 : 0) : poolAccounts.length > 0 ? readyStates.length : connected ? 1 : 0
  const totalAccounts = isPublic ? (connected ? 1 : 0) : poolAccounts.length

  let earliestCooldown: number | null = null
  let cooldownReason: string | null = null
  for (const entry of accountStates) {
    if (!entry.state.ready && entry.state.cooldownUntil !== null && entry.state.cooldownUntil > now) {
      if (earliestCooldown === null || entry.state.cooldownUntil < earliestCooldown) {
        earliestCooldown = entry.state.cooldownUntil
        cooldownReason = entry.state.reason ?? null
      }
    }
  }

  let status: ModelSchema.AvailabilityStatus
  let reason: string | null = null
  let cooldownUntil: number | null = null

  if (!connected) {
    status = "disconnected"
    reason = "No active credential or connection for this provider"
  } else if (!model.enabled) {
    status = "disabled"
    reason = "Disabled by configuration or feature flag"
  } else if (model.status === "deprecated") {
    status = "deprecated"
    reason = "Marked deprecated in model catalog"
  } else if (obs?.status === "deprecated") {
    status = "deprecated"
    reason = obs.error ?? "Model discontinued or rejected by provider API"
  } else if (obs?.status === "unavailable") {
    status = "unavailable"
    reason = obs.error ?? "Model rejected by provider API"
  } else if (!isPublic && poolAccounts.length > 0 && enabledAccounts.length === 0) {
    status = "disabled"
    reason = "All connected accounts for this provider are disabled"
  } else if (!isPublic && enabledAccounts.length > 0 && readyAccounts === 0) {
    if (earliestCooldown !== null) {
      status = "cooldown"
      cooldownUntil = earliestCooldown
      reason = cooldownReason ?? "Cooling down after provider rate limit or load shedding"
    } else if (enabledAccounts.every((a) => a.status === "auth_error")) {
      status = "auth_error"
      reason = enabledAccounts[0]?.lastErrorMessage ?? "Credentials require re-authentication"
    } else if (enabledAccounts.every((a) => a.status === "quota_exceeded")) {
      status = "unavailable"
      cooldownUntil = earliestCooldown
      reason = enabledAccounts[0]?.lastErrorMessage ?? "Connected account quota exceeded"
    } else {
      status = "cooldown"
      reason = enabledAccounts[0]?.lastErrorMessage ?? "Accounts temporarily unavailable"
    }
  } else if (isPublic && obs?.status === "cooldown" && now - obs.checkedAt < 60_000) {
    status = "cooldown"
    cooldownUntil = obs.checkedAt + 60_000
    reason = obs.error ?? "Recent provider rate limit in public mode"
  } else if (obs?.status === "active") {
    status = "active"
    reason = "Verified active via live check"
  } else {
    status = "ready"
    reason = "Configured and ready (unprobed)"
  }

  const cooldownRemainingMs = cooldownUntil !== null ? Math.max(0, cooldownUntil - now) : 0

  return {
    id: model.id,
    modelID: model.modelID,
    providerID: model.providerID,
    providerName,
    integrationID,
    name: model.name,
    ...(model.type !== undefined ? { type: model.type } : {}),
    ...(model.family !== undefined ? { family: model.family } : {}),
    catalogStatus: model.status,
    enabled: model.enabled,
    connected,
    isDefault,
    isSmallDefault,
    status,
    verified: status === "active",
    reason,
    readyAccounts,
    totalAccounts,
    cooldownUntil,
    cooldownRemainingMs,
    lastCheckedAt: obs?.checkedAt ?? null,
    lastLatencyMs: obs?.latencyMs ?? null,
    lastError: obs?.error ?? null,
    lastAccountMask: obs?.accountMask ?? null,
    lastSource: obs?.source ?? null,
    contextLimit: model.limit.context,
    outputLimit: model.limit.output,
    free: isFreeModel(model),
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const models = yield* Model.Service
    const providers = yield* Provider.Service
    const integrations = yield* Integration.Service
    const pool = yield* IntegrationPool.Service
    const resolver = yield* ModelResolver.Service
    const health = yield* ModelHealth.Service
    const config = yield* Config.Service
    const publicMode = yield* PublicMode.Service
    const publicConfig = yield* PublicConfig.Service
    const llm = yield* LLMClient.Service
    const bus = yield* Bus.Service

    const computeStatuses = Effect.fn("ModelAvailability.statuses")(function* (query: StatusQuery = {}) {
      const now = yield* Clock.currentTimeMillis
      const providerSnapshot = yield* providers.snapshot()
      const activeCatalogModels = yield* models.all()
      const defaultInfo = yield* models.default()
      const integrationsList = yield* integrations.list()
      const poolOverview = yield* pool.overview()
      const healthMap = yield* health.all()
      const isPublic = publicMode.enabled

      const smallInfo = defaultInfo ? yield* models.small(defaultInfo.providerID) : undefined
      const integrationById = new Map(integrationsList.map((i) => [i.id, i]))
      const poolByIntegration = new Map(poolOverview.pools.map((p) => [p.integrationID, p]))
      const availableSet = new Set(providerSnapshot.available.map((item) => item.provider.id))
      const activeByKey = new Map<string, ModelSchema.Info>()
      for (const item of activeCatalogModels) {
        activeByKey.set(modelObservationKey(item.providerID, item.id), item)
      }

      const typeFilter = new Set<string>(query.types && query.types.length > 0 ? query.types : ["chat"])
      const rows: ModelSchema.StatusInfo[] = []
      const seen = new Set<string>()

      for (const [providerID, record] of providerSnapshot.records) {
        if (query.providerID && providerID !== query.providerID) continue
        const connected = availableSet.has(providerID)
        if (!connected && !query.includeDisconnected) continue

        const integrationID = record.provider.integrationID ?? Integration.ID.make(providerID)
        const poolSummary = poolByIntegration.get(integrationID)
        const providerIntegration = integrationById.get(integrationID)
        const providerConnected =
          connected &&
          (isPublic ||
            record.provider.activation === "enabled" ||
            (poolSummary?.totalAccounts ?? 0) > 0 ||
            (providerIntegration?.connections.length ?? 0) > 0 ||
            (record.provider.integrationID === undefined && !providerIntegration))

        for (const [id, rawModel] of record.models) {
          const key = modelObservationKey(providerID, id)
          if (seen.has(key)) continue
          seen.add(key)

          const model = activeByKey.get(key) ?? rawModel
          const modelType = model.type ?? "chat"
          if (!typeFilter.has(modelType)) continue

          const obs = resolveObservation(healthMap, model)
          const isDefault = defaultInfo !== undefined && defaultInfo.providerID === providerID && defaultInfo.id === model.id
          const isSmallDefault = smallInfo !== undefined && smallInfo.providerID === providerID && smallInfo.id === model.id

          rows.push(
            deriveStatusInfo({
              model,
              providerName: record.provider.name || providerID,
              integrationID,
              connected: providerConnected,
              isPublic,
              poolSummary,
              obs,
              isDefault,
              isSmallDefault,
              now,
            }),
          )
        }
      }

      // Include custom models added to connected providers that aren't in Provider.records map directly
      for (const model of activeCatalogModels) {
        if (query.providerID && model.providerID !== query.providerID) continue
        const key = modelObservationKey(model.providerID, model.id)
        if (seen.has(key)) continue
        const modelType = model.type ?? "chat"
        if (!typeFilter.has(modelType)) continue
        seen.add(key)
        const record = providerSnapshot.records.get(model.providerID)
        const integrationID = record?.provider.integrationID ?? Integration.ID.make(model.providerID)
        const poolSummary = poolByIntegration.get(integrationID)
        const obs = resolveObservation(healthMap, model)
        rows.push(
          deriveStatusInfo({
            model,
            providerName: record?.provider.name || model.providerID,
            integrationID,
            connected: availableSet.has(model.providerID),
            isPublic,
            poolSummary,
            obs,
            isDefault: defaultInfo !== undefined && defaultInfo.providerID === model.providerID && defaultInfo.id === model.id,
            isSmallDefault: smallInfo !== undefined && smallInfo.providerID === model.providerID && smallInfo.id === model.id,
            now,
          }),
        )
      }

      const statusRank: Record<ModelSchema.AvailabilityStatus, number> = {
        active: 0,
        ready: 1,
        cooldown: 2,
        auth_error: 3,
        unavailable: 4,
        deprecated: 5,
        disabled: 6,
        disconnected: 7,
      }

      rows.sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
        if (a.connected !== b.connected) return a.connected ? -1 : 1
        const rankDiff = statusRank[a.status] - statusRank[b.status]
        if (rankDiff !== 0) return rankDiff
        const pDiff = a.providerID.localeCompare(b.providerID)
        if (pDiff !== 0) return pDiff
        return a.id.localeCompare(b.id)
      })

      const counts = {
        total: rows.length,
        active: rows.filter((m) => m.status === "active").length,
        ready: rows.filter((m) => m.status === "ready").length,
        cooldown: rows.filter((m) => m.status === "cooldown").length,
        deprecated: rows.filter((m) => m.status === "deprecated").length,
        unavailable: rows.filter((m) => m.status === "unavailable").length,
        authError: rows.filter((m) => m.status === "auth_error").length,
        disconnected: rows.filter((m) => m.status === "disconnected").length,
        disabled: rows.filter((m) => m.status === "disabled").length,
        verified: rows.filter((m) => m.verified).length,
      }

      return {
        defaultModel: defaultInfo ? `${defaultInfo.providerID}/${defaultInfo.id}` : null,
        smallModel: smallInfo ? `${smallInfo.providerID}/${smallInfo.id}` : null,
        counts,
        models: rows,
        updatedAt: now,
      } satisfies ModelSchema.StatusSummary
    })

    const probeOne = Effect.fn("ModelAvailability.probeOne")(function* (
      target: ModelSchema.StatusInfo,
      isPublic: boolean,
    ) {
      const startedAt = Date.now()
      const modelInfo = yield* models.get(target.providerID, target.id)
      if (!modelInfo) {
        return {
          providerID: target.providerID,
          modelID: target.id,
          status: "unavailable",
          latencyMs: Date.now() - startedAt,
          accountMask: null,
          error: `Model ${target.providerID}/${target.id} is not loaded in active catalog`,
          checkedAt: Date.now(),
        } satisfies ModelSchema.ProbeItemResult
      }

      const provider = yield* providers.get(target.providerID)
      const integrationID = provider?.integrationID ?? Integration.ID.make(target.providerID)
      const accountCount = !isPublic ? yield* pool.countAccounts(integrationID) : 0

      if (!isPublic && accountCount > 0) {
        const acquired = yield* pool
          .acquire({
            integrationID,
            modelID: modelInfo.id,
            waitTimeoutMs: 250,
          })
          .pipe(
            Effect.map((opt) => ({ ok: true as const, opt })),
            Effect.catchIf(
              (err): err is IntegrationPool.PoolExhaustedError => err instanceof IntegrationPool.PoolExhaustedError,
              (err) => Effect.succeed({ ok: false as const, exhausted: err }),
            ),
          )

        if (!acquired.ok) {
          const status: ModelSchema.AvailabilityStatus =
            acquired.exhausted.reason === "cooldown" || acquired.exhausted.reason === "busy"
              ? "cooldown"
              : acquired.exhausted.reason === "all_disabled"
                ? "disabled"
                : acquired.exhausted.reason === "no_accounts"
                  ? "disconnected"
                  : target.status === "auth_error"
                    ? "auth_error"
                    : "unavailable"
          return {
            providerID: target.providerID,
            modelID: target.id,
            status,
            latencyMs: Date.now() - startedAt,
            accountMask: null,
            error: pool.sanitizeMessage(acquired.exhausted.message),
            checkedAt: Date.now(),
          } satisfies ModelSchema.ProbeItemResult
        }

        const lease: Lease | undefined = Option.getOrUndefined(acquired.opt)
        if (!lease) {
          return {
            providerID: target.providerID,
            modelID: target.id,
            status: "disconnected",
            latencyMs: Date.now() - startedAt,
            accountMask: null,
            error: "No account lease available",
            checkedAt: Date.now(),
          } satisfies ModelSchema.ProbeItemResult
        }

        const accountMask = IntegrationPool.maskAccountKey(lease.accountKey)
        const exec = Effect.gen(function* () {
          const resolved = yield* resolver.resolveModel(modelInfo)
          const responseOpt = yield* llm
            .generate(
              ai.request({
                model: resolved.model,
                prompt: "Reply only OK.",
                headers: { "x-opencode-session": SessionID.create() },
              }),
            )
            .pipe(Effect.timeoutOption(DEFAULT_PROBE_TIMEOUT))
          if (Option.isNone(responseOpt)) {
            return yield* Effect.fail(new Error(`Probe timed out after ${DEFAULT_PROBE_TIMEOUT}`))
          }
          return responseOpt.value
        })

        const guarded = pool
          .withMiddleware(exec)
          .pipe(Effect.provideService(IntegrationPool.CurrentLease, lease.ref))
        const exit = yield* Effect.uninterruptibleMask((restore) =>
          Effect.exit(restore(guarded)).pipe(Effect.onInterrupt(() => lease.releaseNeutral())),
        )
        const latencyMs = Math.max(0, Date.now() - startedAt)

        if (Exit.isSuccess(exit)) {
          const tokens = SessionUsage.tokens(exit.value.usage)
          yield* lease.releaseSuccess({ inputTokens: tokens.input, outputTokens: tokens.output })
          const obs = yield* health.recordSuccess({
            providerID: target.providerID,
            modelID: target.id,
            latencyMs,
            source: "probe",
            accountMask,
          })
          return {
            providerID: target.providerID,
            modelID: target.id,
            status: "active",
            latencyMs,
            accountMask,
            error: null,
            checkedAt: obs.checkedAt,
          } satisfies ModelSchema.ProbeItemResult
        }

        const failure = Option.getOrUndefined(Exit.findErrorOption(exit)) ?? exit.cause
        const classified = pool.classifyError(failure, undefined, modelInfo.id)
        if (classified.kind !== "non_account") {
          yield* lease.releaseFailure(classified)
        } else {
          yield* lease.releaseNeutral()
        }
        const obs = yield* health.recordFailure({
          providerID: target.providerID,
          modelID: target.id,
          error: failure,
          latencyMs,
          source: "probe",
          accountMask,
        })
        const derivedStatus: ModelSchema.AvailabilityStatus = obs?.status ?? "unavailable"
        return {
          providerID: target.providerID,
          modelID: target.id,
          status: derivedStatus,
          latencyMs,
          accountMask,
          error: obs?.error ?? classified.message,
          checkedAt: obs?.checkedAt ?? Date.now(),
        } satisfies ModelSchema.ProbeItemResult
      }

      // Direct / Public / Keyless probe
      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const resolved = yield* resolver.resolveModel(modelInfo)
          const responseOpt = yield* llm
            .generate(
              ai.request({
                model: resolved.model,
                prompt: "Reply only OK.",
                headers: { "x-opencode-session": SessionID.create() },
              }),
            )
            .pipe(Effect.timeoutOption(DEFAULT_PROBE_TIMEOUT))
          if (Option.isNone(responseOpt)) {
            return yield* Effect.fail(new Error(`Probe timed out after ${DEFAULT_PROBE_TIMEOUT}`))
          }
          return responseOpt.value
        }),
      )
      const latencyMs = Math.max(0, Date.now() - startedAt)
      if (Exit.isSuccess(exit)) {
        const obs = yield* health.recordSuccess({
          providerID: target.providerID,
          modelID: target.id,
          latencyMs,
          source: "probe",
          accountMask: isPublic ? "public" : null,
        })
        return {
          providerID: target.providerID,
          modelID: target.id,
          status: "active",
          latencyMs,
          accountMask: obs.accountMask,
          error: null,
          checkedAt: obs.checkedAt,
        } satisfies ModelSchema.ProbeItemResult
      }
      const failure = Option.getOrUndefined(Exit.findErrorOption(exit)) ?? exit.cause
      const obs = yield* health.recordFailure({
        providerID: target.providerID,
        modelID: target.id,
        error: failure,
        latencyMs,
        source: "probe",
        accountMask: isPublic ? "public" : null,
      })
      return {
        providerID: target.providerID,
        modelID: target.id,
        status: obs?.status ?? "unavailable",
        latencyMs,
        accountMask: obs?.accountMask ?? null,
        error: obs?.error ?? pool.sanitizeMessage(String(failure)),
        checkedAt: obs?.checkedAt ?? Date.now(),
      } satisfies ModelSchema.ProbeItemResult
    })

    const probe = Effect.fn("ModelAvailability.probe")(function* (input: ModelSchema.ProbePayload = {}) {
      const isPublic = publicMode.enabled
      const current = yield* computeStatuses({
        providerID: input.providerID,
        includeDisconnected: false,
      })

      let targets = current.models
      if (input.modelID) {
        targets = targets.filter((m) => m.id === input.modelID)
      } else {
        targets = targets.filter((m) => m.connected && m.enabled && m.catalogStatus !== "deprecated")
        if (input.includeUnverifiedOnly) {
          targets = targets.filter((m) => !m.verified)
        }
        const limit = input.limit ?? DEFAULT_PROBE_LIMIT
        if (targets.length > limit) {
          targets = targets.slice(0, limit)
        }
      }

      const results = yield* Effect.forEach(targets, (target) => probeOne(target, isPublic), {
        concurrency: DEFAULT_PROBE_CONCURRENCY,
      })

      const summary = yield* computeStatuses({
        providerID: input.providerID,
        includeDisconnected: false,
      })

      return {
        probed: results.length,
        active: results.filter((r) => r.status === "active").length,
        inactive: results.filter((r) => r.status !== "active").length,
        results,
        summary,
      } satisfies ModelSchema.ProbeResponse
    })

    const selectDefault = Effect.fn("ModelAvailability.selectDefault")(function* (input: {
      readonly providerID: ProviderSchema.ID
      readonly modelID: ModelSchema.ID
    }) {
      const existing = yield* models.get(input.providerID, input.modelID)
      if (!existing) {
        return yield* new ModelUnavailableForSelectionError({
          providerID: input.providerID,
          modelID: input.modelID,
          message: `Model not found: ${input.providerID}/${input.modelID}`,
        })
      }
      const ref = `${input.providerID}/${input.modelID}`
      const isPublic = publicMode.enabled
      if (isPublic) {
        yield* publicConfig.setSettings({ defaultModel: ref }).pipe(Effect.ignore)
      } else if (config.update) {
        yield* config.update({ model: ref }).pipe(Effect.ignore)
      }
      if (config.reload) {
        yield* config.reload().pipe(Effect.ignore)
      }
      // Wait briefly for ConfigProviderPlugin -> Provider -> Model propagation to settle so immediate CLI/API reads match.
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const current = yield* models.default()
        if (current?.providerID === input.providerID && current.id === input.modelID) break
        yield* Effect.sleep("25 millis")
      }
      yield* bus
        .publish(
          Model.Event.HealthUpdated,
          {
            providerID: input.providerID,
            modelID: input.modelID,
            status: (yield* computeStatuses({ providerID: input.providerID, includeDisconnected: false })).models.find(
              (m) => m.id === input.modelID,
            )?.status ?? "ready",
          },
        )
        .pipe(Effect.ignore)

      return yield* computeStatuses({ includeDisconnected: false })
    })

    return Service.of({
      statuses: computeStatuses,
      probe,
      selectDefault,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Model.node,
    Provider.node,
    Integration.node,
    IntegrationPool.node,
    ModelResolver.node,
    ModelHealth.node,
    Config.node,
    PublicMode.node,
    PublicConfig.node,
    llmClient,
    Bus.node,
  ],
})
