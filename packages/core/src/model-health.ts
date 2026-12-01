export * as ModelHealth from "./model-health.js"

import { AIError } from "@opencode/ai/effect"
import type { Model as ModelSchema } from "@opencode/schema/model"
import { Provider as ProviderSchema } from "@opencode/schema/provider"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer, Schema, Semaphore } from "effect"
import { Bus } from "./bus.js"
import { KV } from "./kv.js"
import { sanitizeMessage } from "./integration/pool-state.js"
import { Model } from "./model.js"

const KV_PREFIX = "model:health:"

const ObservationStatusSchema = Schema.Literals(["active", "deprecated", "unavailable", "cooldown", "auth_error"])
export type ObservationStatus = typeof ObservationStatusSchema.Type

const StoredObservationSchema = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
  status: ObservationStatusSchema,
  source: Schema.Literals(["probe", "runtime"]),
  checkedAt: Schema.Finite,
  latencyMs: Schema.NullOr(Schema.Finite),
  error: Schema.NullOr(Schema.String),
  accountMask: Schema.NullOr(Schema.String),
})
export type StoredObservation = typeof StoredObservationSchema.Type

const decodeObservation = Schema.decodeUnknownOption(StoredObservationSchema)

export interface Interface {
  readonly get: (providerID: ProviderSchema.ID, modelID: ModelSchema.ID) => Effect.Effect<StoredObservation | undefined>
  readonly all: () => Effect.Effect<ReadonlyMap<string, StoredObservation>>
  readonly recordSuccess: (input: {
    readonly providerID: ProviderSchema.ID
    readonly modelID: ModelSchema.ID
    readonly latencyMs?: number | null
    readonly source: ModelSchema.RuntimeHealthSource
    readonly accountMask?: string | null
  }) => Effect.Effect<StoredObservation>
  readonly recordFailure: (input: {
    readonly providerID: ProviderSchema.ID
    readonly modelID: ModelSchema.ID
    readonly error: unknown
    readonly latencyMs?: number | null
    readonly source: ModelSchema.RuntimeHealthSource
    readonly accountMask?: string | null
  }) => Effect.Effect<StoredObservation | undefined>
  readonly clear: (filter?: {
    readonly providerID?: ProviderSchema.ID
    readonly modelID?: ModelSchema.ID
  }) => Effect.Effect<void>
  readonly classifyModelFailure: (
    error: unknown,
    source: ModelSchema.RuntimeHealthSource,
  ) => { readonly status: ObservationStatus; readonly message: string } | undefined
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelHealth") {}

export function modelObservationKey(providerID: string, modelID: string): string {
  return `${providerID}/${modelID}`
}

function kvKey(providerID: string, modelID: string): string {
  return `${KV_PREFIX}${modelObservationKey(providerID, modelID)}`
}

const DEPRECATED_MESSAGE_PATTERN =
  /\b(?:no longer available|deprecated|decommission(?:ed)?|retired|discontinued|sunset|legacy model)\b/i
const UNAVAILABLE_MODEL_PATTERN =
  /\b(?:model\s+not\s+found|does\s+not\s+exist|unknown\s+model|invalid\s+model|is\s+not\s+found\s+for\s+api\s+version|not\s+supported\s+for|unsupported\s+model|model.*unavailable)\b/i
const AUTH_MESSAGE_PATTERN = /\b(?:unauthoriz|invalid.*key|authentication|expired|revoked|permission denied)\b/i

function extractStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined
  if ("status" in error && typeof (error as { status?: unknown }).status === "number") {
    return (error as { status: number }).status
  }
  if (error instanceof AIError && error.reason && typeof error.reason === "object") {
    const r = error.reason as { readonly status?: unknown; readonly http?: { readonly response?: { readonly status?: unknown } } }
    if (typeof r.status === "number") return r.status
    if (typeof r.http?.response?.status === "number") return r.http.response.status
  }
  return undefined
}

function extractMessage(error: unknown): string {
  if (error instanceof AIError) {
    return sanitizeMessage(error.message || error.reason._tag)
  }
  if (error instanceof Error) {
    return sanitizeMessage(error.message || error.name)
  }
  return sanitizeMessage(String(error))
}

/** Classifies an execution or probe failure into an observable model health status when relevant. */
export function classifyModelFailure(
  error: unknown,
  source: ModelSchema.RuntimeHealthSource,
): { readonly status: ObservationStatus; readonly message: string } | undefined {
  const message = extractMessage(error)
  const status = extractStatusCode(error)

  if (DEPRECATED_MESSAGE_PATTERN.test(message)) {
    return { status: "deprecated", message }
  }
  if (status === 401 || status === 403 || AUTH_MESSAGE_PATTERN.test(message)) {
    return { status: "auth_error", message }
  }
  if (status === 429 || status === 503) {
    return { status: "cooldown", message }
  }
  if (status === 402) {
    return { status: "unavailable", message }
  }

  if (error instanceof AIError) {
    switch (error.reason._tag) {
      case "Authentication":
        return { status: "auth_error", message }
      case "RateLimit":
      case "ProviderInternal":
        return { status: "cooldown", message }
      case "QuotaExceeded":
        return { status: "unavailable", message }
      case "UnknownProvider":
      case "UnsupportedOperation":
        return { status: "unavailable", message }
      case "InvalidRequest": {
        if (UNAVAILABLE_MODEL_PATTERN.test(message) || status === 404 || status === 410) {
          return { status: "unavailable", message }
        }
        // Minimal probes send a trivial fixed prompt, so an invalid-request failure indicates the model itself failed.
        if (source === "probe") {
          return { status: "unavailable", message }
        }
        return undefined
      }
      case "Transport":
      case "Timeout":
        return source === "probe" ? { status: "unavailable", message } : undefined
      default:
        return source === "probe" ? { status: "unavailable", message } : undefined
    }
  }

  if (UNAVAILABLE_MODEL_PATTERN.test(message) || status === 404 || status === 410) {
    return { status: "unavailable", message }
  }

  if (error && typeof error === "object" && "_tag" in error) {
    const tag = String((error as { _tag?: unknown })._tag)
    if (
      tag === "Generate.ModelNotFoundError" ||
      tag === "Generate.UnsupportedModelError" ||
      tag === "SessionRunnerModel.UnsupportedPackageError" ||
      tag === "SessionRunnerModel.ModelConfigurationError" ||
      tag === "SessionRunnerModel.ModelInitializationError" ||
      tag === "SessionRunnerModel.UnresolvedProviderVariablesError"
    ) {
      return { status: "unavailable", message }
    }
    if (tag === "Integration.AuthorizationError" || tag === "Integration.OAuthError") {
      return { status: "auth_error", message }
    }
  }

  return source === "probe" ? { status: "unavailable", message } : undefined
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const bus = yield* Bus.Service
    const writeLock = Semaphore.makeUnsafe(1)
    const cache = new Map<string, StoredObservation>()

    const initialEntries = yield* KV.scanAll(kv, KV_PREFIX).pipe(Effect.orElseSucceed(() => []))
    for (const entry of initialEntries) {
      const decoded = decodeObservation(entry.value)
      if (decoded._tag === "Some") {
        const obs = decoded.value
        cache.set(modelObservationKey(obs.providerID, obs.modelID), obs)
      }
    }

    const persist = (obs: StoredObservation) =>
      writeLock.withPermit(
        Effect.gen(function* () {
          const key = modelObservationKey(obs.providerID, obs.modelID)
          cache.set(key, obs)
          yield* kv.set(kvKey(obs.providerID, obs.modelID), obs as unknown as KV.Value).pipe(Effect.ignore)
          yield* bus
            .publish(Model.Event.HealthUpdated, {
              providerID: ProviderSchema.ID.make(obs.providerID),
              modelID: Model.ID.make(obs.modelID),
              status: obs.status,
            })
            .pipe(Effect.ignore)
          return obs
        }),
      )

    return Service.of({
      get: (providerID, modelID) => Effect.sync(() => cache.get(modelObservationKey(providerID, modelID))),
      all: () => Effect.sync(() => new Map(cache)),
      recordSuccess: (input) =>
        Effect.gen(function* () {
          const checkedAt = yield* Clock.currentTimeMillis
          const obs: StoredObservation = {
            providerID: input.providerID,
            modelID: input.modelID,
            status: "active",
            source: input.source,
            checkedAt,
            latencyMs: input.latencyMs !== undefined && input.latencyMs !== null && Number.isFinite(input.latencyMs)
              ? Math.max(0, Math.round(input.latencyMs))
              : null,
            error: null,
            accountMask: input.accountMask ?? null,
          }
          return yield* persist(obs)
        }),
      recordFailure: (input) =>
        Effect.gen(function* () {
          const classified = classifyModelFailure(input.error, input.source)
          if (!classified) return undefined
          const checkedAt = yield* Clock.currentTimeMillis
          const obs: StoredObservation = {
            providerID: input.providerID,
            modelID: input.modelID,
            status: classified.status,
            source: input.source,
            checkedAt,
            latencyMs: input.latencyMs !== undefined && input.latencyMs !== null && Number.isFinite(input.latencyMs)
              ? Math.max(0, Math.round(input.latencyMs))
              : null,
            error: classified.message,
            accountMask: input.accountMask ?? null,
          }
          return yield* persist(obs)
        }),
      clear: (filter) =>
        writeLock.withPermit(
          Effect.gen(function* () {
            if (filter?.providerID && filter?.modelID) {
              const key = modelObservationKey(filter.providerID, filter.modelID)
              cache.delete(key)
              yield* kv.remove(kvKey(filter.providerID, filter.modelID)).pipe(Effect.ignore)
              return
            }
            const prefix = filter?.providerID ? `${filter.providerID}/` : ""
            for (const [key, obs] of Array.from(cache.entries())) {
              if (!prefix || key.startsWith(prefix)) {
                cache.delete(key)
                yield* kv.remove(kvKey(obs.providerID, obs.modelID)).pipe(Effect.ignore)
              }
            }
          }),
        ),
      classifyModelFailure,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [KV.node, Bus.node],
})
