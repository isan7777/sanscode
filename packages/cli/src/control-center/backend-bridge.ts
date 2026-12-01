import type {
  CredentialEntry,
  FormField,
  IntegrationInfo,
  IntegrationMethod,
  IntegrationPoolAccountInfo,
  IntegrationPoolActivityEntry,
  IntegrationPoolStrategy,
  ModelStatusSummary,
  OpenCodeClient,
  SessionStatsInfo,
} from "@opencode/client"
import { OpenCode } from "@opencode/client/promise"
import { Service, type Endpoint } from "@opencode/client/effect/service"
import { Integration } from "@opencode/schema/integration"
import { IntegrationPool } from "@opencode/schema/integration-pool"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Schema } from "effect"
import { CONTROL_CENTER_HOST, maskAccountIdentifier, redactSensitiveText } from "./security"
import type {
  DashboardAccount,
  DashboardActivityItem,
  DashboardFormField,
  DashboardFormValue,
  DashboardIntegration,
  DashboardIntegrationMethod,
  DashboardModelsSummary,
  DashboardOverviewSummary,
  DashboardPoolSummary,
  DashboardSettings,
  DashboardStateSnapshot,
  DashboardWsMessage,
} from "./types"

type Subscriber = (message: DashboardWsMessage) => void

const CONTROL_CENTER_SENSITIVE_EVENT_TYPES = new Set([
  "plugin.updated",
  "pool.updated",
  "pool.activity",
  "integration.updated",
  "credential.updated",
  "credential.switched",
  "config.updated",
  "model.updated",
  "model.health.updated",
  "session.status",
  "session.idle",
  "session.error",
])

const decodeActivityEntry = Schema.decodeUnknownOption(IntegrationPool.ActivityEntry)
const decodeIntegrationID = Schema.decodeUnknownSync(Integration.ID)
const decodeProviderID = Schema.decodeUnknownSync(Provider.ID)
const decodeModelID = Schema.decodeUnknownSync(Model.ID)
const decodeStrategy = Schema.decodeUnknownSync(IntegrationPool.Strategy)

function asIntegrationID(id: string): Integration.ID {
  return decodeIntegrationID(id)
}

function asProviderID(id: string): Provider.ID {
  return decodeProviderID(id)
}

function asModelID(id: string): Model.ID {
  return decodeModelID(id)
}

function emptyModelsSummary(now: number): DashboardModelsSummary {
  return {
    defaultModel: null,
    smallModel: null,
    counts: {
      total: 0,
      active: 0,
      ready: 0,
      cooldown: 0,
      deprecated: 0,
      unavailable: 0,
      authError: 0,
      disconnected: 0,
      disabled: 0,
      verified: 0,
    },
    models: [],
    updatedAt: now,
  }
}

function sanitizeModelsSummary(summary: ModelStatusSummary, now: number): DashboardModelsSummary {
  return {
    defaultModel: summary.defaultModel,
    smallModel: summary.smallModel,
    counts: { ...summary.counts },
    models: summary.models.map((m) => {
      const cooldownUntil = toNullableNum(m.cooldownUntil)
      const cooldownRemainingMs = cooldownUntil !== null ? Math.max(0, cooldownUntil - now) : 0
      return {
        id: m.id,
        modelID: m.modelID,
        providerID: m.providerID,
        providerName: m.providerName,
        integrationID: m.integrationID,
        name: m.name,
        ...(m.family !== undefined ? { family: m.family } : {}),
        catalogStatus: m.catalogStatus,
        enabled: m.enabled,
        connected: m.connected,
        isDefault: m.isDefault,
        isSmallDefault: m.isSmallDefault,
        status: m.status,
        verified: m.verified,
        reason: m.reason ? redactSensitiveText(m.reason) : null,
        readyAccounts: m.readyAccounts,
        totalAccounts: m.totalAccounts,
        cooldownUntil,
        cooldownRemainingMs,
        lastCheckedAt: toNullableNum(m.lastCheckedAt),
        lastLatencyMs: toNullableNum(m.lastLatencyMs),
        lastError: m.lastError ? redactSensitiveText(m.lastError) : null,
        lastAccountMask: m.lastAccountMask ?? null,
        lastSource: m.lastSource ?? null,
        contextLimit: m.contextLimit,
        outputLimit: m.outputLimit,
        free: m.free,
      }
    }),
    updatedAt: toNum(summary.updatedAt, now),
  }
}

function asStrategy(value: IntegrationPoolStrategy): IntegrationPool.Strategy {
  return decodeStrategy(value)
}

function toNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback
}

function toOptNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

function toNullableNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

function toOptFiniteNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

function sanitizeFormFields(form: ReadonlyArray<FormField> | undefined): ReadonlyArray<DashboardFormField> | undefined {
  return form?.map((field) => {
    const base: Omit<DashboardFormField, "type"> = {
      id: field.key,
      label: field.title ?? field.key,
      description: field.description,
      secret: field.type === "string" && /secret|key|token|password/i.test(field.key),
    }
    if (field.type === "external") {
      return {
        ...base,
        type: "external",
        url: field.url,
      }
    }
    const when = field.when?.map((item) => ({ key: item.key, op: item.op, value: item.value }))
    if (field.type === "string") {
      return {
        ...base,
        type: "string",
        placeholder: field.placeholder,
        required: field.required,
        hidden: field.hidden,
        default: field.default,
        format: field.format,
        custom: field.custom,
        minLength: field.minLength,
        maxLength: field.maxLength,
        pattern: field.pattern,
        options: field.options?.map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
        })),
        ...(when ? { when } : {}),
      }
    }
    if (field.type === "number" || field.type === "integer") {
      return {
        ...base,
        type: field.type,
        required: field.required,
        hidden: field.hidden,
        default: toOptFiniteNum(field.default),
        minimum: toOptFiniteNum(field.minimum),
        maximum: toOptFiniteNum(field.maximum),
        ...(when ? { when } : {}),
      }
    }
    if (field.type === "boolean") {
      return {
        ...base,
        type: "boolean",
        required: field.required,
        hidden: field.hidden,
        default: field.default,
        ...(when ? { when } : {}),
      }
    }
    return {
      ...base,
      type: "multiselect",
      required: field.required,
      hidden: field.hidden,
      custom: field.custom,
      default: field.default ? [...field.default] : undefined,
      minItems: field.minItems,
      maxItems: field.maxItems,
      options: field.options.map((opt) => ({
        value: opt.value,
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      })),
      ...(when ? { when } : {}),
    }
  })
}

function sanitizeMethods(methods: ReadonlyArray<IntegrationMethod>): ReadonlyArray<DashboardIntegrationMethod> {
  return methods.map((method) => {
    if (method.type === "env") {
      return { type: "env", names: [...method.names] }
    }
    if (method.type === "command") {
      return { type: "command", id: method.id, label: method.label }
    }
    if (method.type === "key") {
      return {
        type: "key",
        label: method.label,
        form: sanitizeFormFields(method.form),
      }
    }
    return {
      type: method.type,
      id: method.id,
      label: method.label,
      form: sanitizeFormFields(method.form),
    }
  })
}

export function sanitizeActivityEntry(entry: IntegrationPoolActivityEntry): DashboardActivityItem {
  const durationMs = toOptNum(entry.durationMs)
  const inputTokens = toOptNum(entry.inputTokens)
  const outputTokens = toOptNum(entry.outputTokens)
  const retryAfterMs = toOptNum(entry.retryAfterMs)
  const cooldownUntil = toOptNum(entry.cooldownUntil)
  return {
    id: entry.id,
    timestamp: toNum(entry.timestamp, Date.now()),
    kind: entry.kind,
    ...(entry.integrationID !== undefined ? { integrationID: entry.integrationID } : {}),
    ...(entry.accountKey !== undefined ? { accountKey: entry.accountKey } : {}),
    ...(entry.maskedAccountID !== undefined
      ? { maskedAccountID: entry.maskedAccountID }
      : entry.accountKey
        ? { maskedAccountID: maskAccountIdentifier(entry.accountKey) }
        : {}),
    ...(entry.label !== undefined ? { label: entry.label } : {}),
    ...(entry.modelID !== undefined ? { modelID: entry.modelID } : {}),
    ...(entry.status !== undefined ? { status: entry.status } : {}),
    ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(entry.activeInFlight !== undefined ? { activeInFlight: entry.activeInFlight } : {}),
    ...(entry.poolInFlight !== undefined ? { poolInFlight: entry.poolInFlight } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(entry.scopeType !== undefined ? { scopeType: entry.scopeType } : {}),
    ...(entry.scopeKey !== undefined ? { scopeKey: entry.scopeKey } : {}),
    ...(entry.errorKind !== undefined ? { errorKind: entry.errorKind } : {}),
    ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
    ...(entry.strategy !== undefined ? { strategy: entry.strategy } : {}),
    ...(entry.fromAccount !== undefined ? { fromAccount: entry.fromAccount } : {}),
    ...(entry.toAccount !== undefined ? { toAccount: entry.toAccount } : {}),
    ...(entry.rateLimitRemainingRequests !== undefined
      ? { rateLimitRemainingRequests: toNullableNum(entry.rateLimitRemainingRequests) }
      : {}),
    ...(entry.rateLimitRemainingTokens !== undefined
      ? { rateLimitRemainingTokens: toNullableNum(entry.rateLimitRemainingTokens) }
      : {}),
    ...(entry.reason !== undefined ? { reason: redactSensitiveText(entry.reason) } : {}),
    ...(entry.message !== undefined ? { message: redactSensitiveText(entry.message) } : {}),
  }
}

export class ControlCenterBridge {
  readonly endpoint: Endpoint
  readonly client: OpenCodeClient
  readonly port: number
  readonly directory: string
  private readonly pathsHint: { readonly data?: string; readonly log?: string } | undefined
  private readonly subscribers = new Set<Subscriber>()
  private readonly localActivity: DashboardActivityItem[] = []
  private readonly abortController = new AbortController()
  private pumpPromise: Promise<void> | undefined
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined

  constructor(options: {
    readonly endpoint: Endpoint
    readonly port: number
    readonly directory?: string
    readonly paths?: { readonly data?: string; readonly log?: string }
  }) {
    this.endpoint = options.endpoint
    this.port = options.port
    this.directory = options.directory ?? process.cwd()
    this.pathsHint = options.paths
    this.client = OpenCode.make({
      baseUrl: options.endpoint.url,
      headers: {
        ...Service.headers(options.endpoint),
        "x-sanscode-control-center": `http://${CONTROL_CENTER_HOST}:${options.port}`,
      },
    })
  }

  private locationQuery() {
    return { location: { directory: this.directory } }
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn)
    return () => {
      this.subscribers.delete(fn)
    }
  }

  private broadcast(message: DashboardWsMessage) {
    for (const fn of this.subscribers) {
      try {
        fn(message)
      } catch {
        // Isolate misbehaving subscriber cleanup from other live clients.
      }
    }
  }

  startEventSync() {
    if (this.pumpPromise) return
    this.pumpPromise = this.runEventLoop()
    this.heartbeatTimer = setInterval(() => {
      this.broadcast({ type: "heartbeat", timestamp: Date.now() })
    }, 15_000)
    this.heartbeatTimer.unref()
  }

  async stop() {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer)
      this.snapshotTimer = undefined
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    this.abortController.abort()
    await this.pumpPromise?.catch(() => {})
    this.subscribers.clear()
  }

  private scheduleSnapshotBroadcast(delayMs = 45) {
    if (this.subscribers.size === 0 || this.abortController.signal.aborted) return
    if (this.snapshotTimer) return
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined
      void this.fetchSnapshot()
        .then((snapshot) => {
          this.broadcast({ type: "snapshot", data: snapshot })
        })
        .catch(() => {})
    }, delayMs)
    this.snapshotTimer.unref()
  }

  private pushLocalActivity(entry: DashboardActivityItem) {
    this.localActivity.push(entry)
    if (this.localActivity.length > 300) {
      this.localActivity.splice(0, this.localActivity.length - 300)
    }
    this.broadcast({ type: "activity", entry })
  }

  private async runEventLoop() {
    let backoffMs = 250
    while (!this.abortController.signal.aborted) {
      try {
        const stream = this.client.event.subscribe({ signal: this.abortController.signal })
        backoffMs = 250
        for await (const raw of stream) {
          if (this.abortController.signal.aborted) break
          const event = raw as { readonly type?: string; readonly data?: Record<string, unknown> }
          const eventType = event.type ?? ""
          if (!eventType || eventType === "server.connected") continue

          if (eventType === "pool.activity") {
            const parsed = decodeActivityEntry(event.data?.entry)
            if (parsed._tag === "Some") {
              this.broadcast({ type: "activity", entry: sanitizeActivityEntry(parsed.value) })
            }
            this.scheduleSnapshotBroadcast(40)
            continue
          }

          if (eventType === "credential.updated") {
            const credID = typeof event.data?.credentialID === "string" ? event.data.credentialID : undefined
            const intID = typeof event.data?.integrationID === "string" ? event.data.integrationID : undefined
            const acctKey = credID ? `credential:${credID}` : undefined
            this.pushLocalActivity({
              id: `cred_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              timestamp: Date.now(),
              kind: "account_updated",
              ...(intID ? { integrationID: intID } : {}),
              ...(acctKey ? { accountKey: acctKey, maskedAccountID: maskAccountIdentifier(acctKey) } : {}),
              message: `Credential synchronized${intID ? ` for ${intID}` : ""}${acctKey ? ` (${maskAccountIdentifier(acctKey)})` : ""}`,
            })
          }

          if (eventType === "session.error") {
            const errObj = event.data?.error as { readonly message?: string; readonly name?: string } | undefined
            const msg = redactSensitiveText(errObj?.message ?? errObj?.name ?? "Session error")
            this.pushLocalActivity({
              id: `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              timestamp: Date.now(),
              kind: "request_failed",
              outcome: "failure",
              errorKind: errObj?.name ?? "session_error",
              reason: msg,
              message: msg,
            })
          }

          if (CONTROL_CENTER_SENSITIVE_EVENT_TYPES.has(eventType)) {
            this.broadcast({ type: "backend_event", eventType, timestamp: Date.now() })
            this.scheduleSnapshotBroadcast(50)
          }
        }
      } catch {
        if (this.abortController.signal.aborted) break
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, backoffMs)
          timer.unref()
        })
        backoffMs = Math.min(5_000, backoffMs * 2)
      }
    }
  }

  async fetchUsage(options?: { readonly days?: number; readonly all?: boolean }): Promise<SessionStatsInfo | null> {
    const to = Date.now()
    const days = options?.all ? undefined : (options?.days ?? 30)
    const from = days !== undefined ? to - days * 86_400_000 : 0
    return this.client.experimental.session
      .stats(
        {
          from,
          to,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          tools: "summary",
        },
        { signal: AbortSignal.timeout(10_000) },
      )
      .catch(() => null)
  }

  async fetchSnapshot(options?: { readonly usageDays?: number }): Promise<DashboardStateSnapshot> {
    const now = Date.now()
    const [serverInfo, poolOverviewRes, integrationsList, credentialsList, configEntries, usage, modelsRes] =
      await Promise.all([
        this.client.server.info({ signal: AbortSignal.timeout(8_000) }),
        this.client.pool.status(this.locationQuery(), { signal: AbortSignal.timeout(8_000) }),
        this.client.integration
          .list(this.locationQuery(), { signal: AbortSignal.timeout(8_000) })
          .then((res) => res.data),
        this.client.credential
          .list({ signal: AbortSignal.timeout(8_000) })
          .catch((): ReadonlyArray<CredentialEntry> => []),
        this.client.config
          .get(this.locationQuery(), { signal: AbortSignal.timeout(8_000) })
          .catch(() => [] as ReadonlyArray<{ readonly config?: Record<string, unknown> }>),
        this.fetchUsage(options?.usageDays === 0 ? { all: true } : { days: options?.usageDays ?? 30 }),
        this.client.model
          .status({ ...this.locationQuery(), includeDisconnected: false }, { signal: AbortSignal.timeout(8_000) })
          .catch(() => null),
      ])

    const modelsSummary = modelsRes ? sanitizeModelsSummary(modelsRes.data, now) : emptyModelsSummary(now)

    const poolOverview = poolOverviewRes.data
    const activeCredentialSet = new Set(credentialsList.filter((c) => c.active).map((c) => c.id))
    const poolByIntegration = new Map(poolOverview.pools.map((p) => [p.integrationID, p]))
    const integrationById = new Map<string, IntegrationInfo>(integrationsList.map((item) => [item.id, item]))

    const accounts: DashboardAccount[] = []
    const integrations: DashboardIntegration[] = []

    const mapPoolAccount = (
      account: IntegrationPoolAccountInfo,
      integration: IntegrationInfo | undefined,
    ): DashboardAccount => {
      const conn = integration?.connections.find((c) =>
        c.type === "credential"
          ? `credential:${c.id}` === account.accountKey
          : `env:${c.name}` === account.accountKey,
      )
      const authStatus =
        conn?.status?.status === "needs_auth"
          ? "needs_auth"
          : account.source === "env"
            ? "env_configured"
            : account.status === "auth_error"
              ? "needs_auth"
              : "connected"
      const scopedCooldowns = (account.scopedCooldowns ?? [])
        .map((s) => ({
          scopeType: s.scopeType,
          scopeKey: s.scopeKey,
          cooldownUntil: toNum(s.cooldownUntil),
          kind: s.kind,
          message: s.message ? redactSensitiveText(s.message) : null,
        }))
        .filter((s) => s.cooldownUntil > now)
      const maxScopedUntil = scopedCooldowns.reduce((max, s) => Math.max(max, s.cooldownUntil), 0)
      const cooldownUntil = toNullableNum(account.cooldownUntil)
      const effectiveUntil = Math.max(cooldownUntil ?? 0, maxScopedUntil) || null
      return {
        accountKey: account.accountKey,
        maskedAccountID: maskAccountIdentifier(account.accountKey),
        integrationID: account.integrationID,
        providerName: integration?.name ?? account.integrationID,
        label: account.label,
        ...(account.email ? { email: account.email } : {}),
        source: account.source,
        credentialID: account.credentialID,
        envVar: account.envVar,
        authType: account.authType,
        methodID: account.methodID,
        enabled: account.enabled,
        activeInStore: account.credentialID !== null && activeCredentialSet.has(account.credentialID),
        authStatus,
        ...(conn?.status?.message ? { authMessage: redactSensitiveText(conn.status.message) } : {}),
        status: account.status,
        priority: account.priority,
        weight: account.weight,
        maxConcurrency: account.maxConcurrency,
        inFlight: account.inFlight,
        queued: account.queued,
        activeSessions: account.activeSessions,
        cooldownUntil,
        cooldownRemainingMs: effectiveUntil !== null ? Math.max(0, effectiveUntil - now) : 0,
        scopedCooldowns,
        safeToReset: account.safeToReset ?? account.status !== "auth_error",
        resetPolicyReason:
          account.resetPolicyReason ??
          (account.status === "auth_error" ? "Requires re-authentication." : "Transient state can be reset."),
        consecutiveFailures: account.consecutiveFailures,
        totalRequests: account.totalRequests,
        successfulRequests: account.successfulRequests,
        failedRequests: account.failedRequests,
        rateLimitHits: account.rateLimitHits,
        totalInputTokens: toNum(account.totalInputTokens),
        totalOutputTokens: toNum(account.totalOutputTokens),
        lastUsedAt: toNullableNum(account.lastUsedAt),
        lastErrorCode: account.lastErrorCode,
        lastErrorMessage: account.lastErrorMessage ? redactSensitiveText(account.lastErrorMessage) : null,
        rateLimitRemainingRequests: toNullableNum(account.rateLimitRemainingRequests),
        rateLimitRemainingTokens: toNullableNum(account.rateLimitRemainingTokens),
        rateLimitResetAt: toNullableNum(account.rateLimitResetAt),
      }
    }

    for (const info of integrationsList) {
      const summary = poolByIntegration.get(info.id)
      const mappedAccounts = summary ? summary.accounts.map((acc) => mapPoolAccount(acc, info)) : []
      accounts.push(...mappedAccounts)
      integrations.push({
        id: info.id,
        name: info.name,
        methods: sanitizeMethods(info.methods),
        strategy: summary?.strategy ?? poolOverview.defaultStrategy,
        totalAccounts: summary?.totalAccounts ?? 0,
        enabledAccounts: summary?.enabledAccounts ?? 0,
        availableAccounts: summary?.availableAccounts ?? 0,
        busyAccounts: summary?.busyAccounts ?? 0,
        cooldownAccounts: summary?.cooldownAccounts ?? 0,
        errorAccounts: summary?.errorAccounts ?? 0,
        inFlightRequests: summary?.inFlightRequests ?? 0,
        queuedRequests: summary?.queuedRequests ?? 0,
        totalRequests: summary?.totalRequests ?? 0,
        successfulRequests: summary?.successfulRequests ?? 0,
        failedRequests: summary?.failedRequests ?? 0,
        rateLimitHits: summary?.rateLimitHits ?? 0,
        accounts: mappedAccounts,
      })
    }

    for (const summary of poolOverview.pools) {
      if (integrationById.has(summary.integrationID)) continue
      const mapped = summary.accounts.map((acc) => mapPoolAccount(acc, undefined))
      accounts.push(...mapped)
      integrations.push({
        id: summary.integrationID,
        name: summary.name,
        methods: [],
        strategy: summary.strategy,
        totalAccounts: summary.totalAccounts,
        enabledAccounts: summary.enabledAccounts,
        availableAccounts: summary.availableAccounts,
        busyAccounts: summary.busyAccounts,
        cooldownAccounts: summary.cooldownAccounts,
        errorAccounts: summary.errorAccounts,
        inFlightRequests: summary.inFlightRequests,
        queuedRequests: summary.queuedRequests,
        totalRequests: summary.totalRequests,
        successfulRequests: summary.successfulRequests,
        failedRequests: summary.failedRequests,
        rateLimitHits: summary.rateLimitHits,
        accounts: mapped,
      })
    }

    integrations.sort((a, b) => a.name.localeCompare(b.name))

    const concurrentActiveAccounts = accounts.filter((a) => a.inFlight > 0).length
    const mergedConfig: Record<string, unknown> = {}
    for (const entry of configEntries) {
      if (entry && typeof entry === "object" && "config" in entry && entry.config && typeof entry.config === "object") {
        Object.assign(mergedConfig, entry.config)
      }
    }

    const overview: DashboardOverviewSummary = {
      totalAccounts: accounts.length,
      totalIntegrations: integrations.length,
      readyAccounts: accounts.filter((a) => a.status === "ready").length,
      busyAccounts: accounts.filter((a) => a.status === "busy").length,
      cooldownAccounts: accounts.filter((a) => a.status === "cooldown" || a.status === "rate_limited").length,
      errorAccounts: accounts.filter((a) => a.status === "auth_error" || a.status === "quota_exceeded").length,
      disabledAccounts: accounts.filter((a) => !a.enabled || a.status === "disabled").length,
      inFlightRequests: poolOverview.inFlightRequests,
      queuedRequests: poolOverview.queuedRequests,
      totalRequests: accounts.reduce((acc, a) => acc + a.totalRequests, 0),
      successfulRequests: accounts.reduce((acc, a) => acc + a.successfulRequests, 0),
      failedRequests: accounts.reduce((acc, a) => acc + a.failedRequests, 0),
      rateLimitHits: accounts.reduce((acc, a) => acc + a.rateLimitHits, 0),
      totalInputTokens: accounts.reduce((acc, a) => acc + a.totalInputTokens, 0),
      totalOutputTokens: accounts.reduce((acc, a) => acc + a.totalOutputTokens, 0),
      defaultStrategy: poolOverview.defaultStrategy,
      updatedAt: now,
    }

    const pool: DashboardPoolSummary = {
      defaultStrategy: poolOverview.defaultStrategy,
      totalIntegrations: poolOverview.totalIntegrations,
      totalAccounts: poolOverview.totalAccounts,
      availableAccounts: poolOverview.availableAccounts,
      inFlightRequests: poolOverview.inFlightRequests,
      queuedRequests: poolOverview.queuedRequests,
      concurrentActiveAccounts,
      multiAccountParallelActive: concurrentActiveAccounts >= 2,
      integrations: integrations.filter((i) => i.totalAccounts > 0),
    }

    const paths = (serverInfo.paths ?? {}) as Record<string, unknown>
    const settings: DashboardSettings = {
      controlCenterHost: CONTROL_CENTER_HOST,
      controlCenterPort: this.port,
      controlCenterUrl: `http://${CONTROL_CENTER_HOST}:${this.port}`,
      backendUrl: this.endpoint.url,
      backendVersion: serverInfo.version,
      publicMode: serverInfo.capabilities?.publicMode === true,
      databasePath: this.pathsHint?.data ?? (typeof paths.data === "string" ? paths.data : undefined),
      logDirectory: this.pathsHint?.log ?? (typeof paths.log === "string" ? paths.log : undefined),
      defaultStrategy: poolOverview.defaultStrategy,
      security: {
        localhostOnly: true,
        csrfProtected: true,
        httpOnlySessionCookie: true,
        secretsRedacted: true,
      },
      safeConfig: {
        default_agent: typeof mergedConfig.default_agent === "string" ? mergedConfig.default_agent : undefined,
        model: modelsSummary.defaultModel ?? (typeof mergedConfig.model === "string" ? mergedConfig.model : undefined),
        small_model:
          modelsSummary.smallModel ??
          (typeof mergedConfig.small_model === "string" ? mergedConfig.small_model : undefined),
        share: typeof mergedConfig.share === "string" ? mergedConfig.share : undefined,
        autoupdate:
          typeof mergedConfig.autoupdate === "boolean" || typeof mergedConfig.autoupdate === "string"
            ? mergedConfig.autoupdate
            : undefined,
      },
    }

    return {
      timestamp: now,
      server: {
        url: this.endpoint.url,
        version: serverInfo.version,
        pid: serverInfo.pid,
        publicMode: serverInfo.capabilities?.publicMode === true,
      },
      overview,
      accounts,
      integrations,
      pool,
      models: modelsSummary,
      usage,
      settings,
    }
  }

  async fetchLogs(options?: {
    readonly limit?: number
    readonly integrationID?: string
    readonly accountKey?: string
    readonly since?: number
  }): Promise<ReadonlyArray<DashboardActivityItem>> {
    const res = await this.client.pool.activity(
      {
        ...this.locationQuery(),
        ...(options?.integrationID ? { integrationID: asIntegrationID(options.integrationID) } : {}),
        ...(options?.accountKey ? { accountKey: options.accountKey } : {}),
        limit: options?.limit ?? 300,
        ...(options?.since !== undefined ? { since: options.since } : {}),
      },
      { signal: AbortSignal.timeout(8_000) },
    )
    const combined = [...res.data.map(sanitizeActivityEntry), ...this.localActivity]
    const filtered = combined.filter((item) => {
      if (options?.integrationID && item.integrationID !== options.integrationID) return false
      if (options?.accountKey && item.accountKey !== options.accountKey) return false
      if (options?.since !== undefined && item.timestamp < options.since) return false
      return true
    })
    filtered.sort((a, b) => a.timestamp - b.timestamp)
    const limit = Math.max(1, Math.min(1_000, options?.limit ?? 300))
    return filtered.slice(-limit)
  }

  async connectKey(input: {
    readonly integrationID: string
    readonly key: string
    readonly label?: string
    readonly answer?: Record<string, DashboardFormValue>
  }) {
    await this.client.integration.connect.key({
      integrationID: asIntegrationID(input.integrationID),
      ...this.locationQuery(),
      key: input.key,
      ...(input.label ? { label: input.label } : {}),
      ...(input.answer ? { answer: input.answer as Record<string, string | number | boolean | string[]> } : {}),
    })
    this.scheduleSnapshotBroadcast(10)
  }

  async connectExternal(input: {
    readonly integrationID: string
    readonly methodID: string
    readonly label?: string
    readonly answer?: Record<string, DashboardFormValue>
  }) {
    await this.client.integration.connect.external({
      integrationID: asIntegrationID(input.integrationID),
      ...this.locationQuery(),
      methodID: input.methodID as Integration.MethodID,
      ...(input.label ? { label: input.label } : {}),
      ...(input.answer ? { answer: input.answer as Record<string, string | number | boolean | string[]> } : {}),
    })
    this.scheduleSnapshotBroadcast(10)
  }

  async startOAuth(input: {
    readonly integrationID: string
    readonly methodID: string
    readonly label?: string
    readonly answer?: Record<string, DashboardFormValue>
  }) {
    const res = await this.client.integration.oauth.connect({
      integrationID: asIntegrationID(input.integrationID),
      ...this.locationQuery(),
      methodID: input.methodID as Integration.MethodID,
      ...(input.label ? { label: input.label } : {}),
      ...(input.answer ? { answer: input.answer as Record<string, string | number | boolean | string[]> } : {}),
    })
    return res.data
  }

  async oauthStatus(integrationID: string, attemptID: string) {
    return this.client.integration.oauth.status({
      integrationID: asIntegrationID(integrationID),
      attemptID: attemptID as Integration.AttemptID,
      ...this.locationQuery(),
    })
  }

  async completeOAuth(integrationID: string, attemptID: string, code: string) {
    await this.client.integration.oauth.complete({
      integrationID: asIntegrationID(integrationID),
      attemptID: attemptID as Integration.AttemptID,
      code,
      ...this.locationQuery(),
    })
    await this.refreshAccounts().catch(() => {})
    this.scheduleSnapshotBroadcast(10)
  }

  async cancelOAuth(integrationID: string, attemptID: string) {
    await this.client.integration.oauth.cancel({
      integrationID: asIntegrationID(integrationID),
      attemptID: attemptID as Integration.AttemptID,
      ...this.locationQuery(),
    })
  }

  async startCommand(input: { readonly integrationID: string; readonly methodID: string; readonly label?: string }) {
    const res = await this.client.integration.command.connect({
      integrationID: asIntegrationID(input.integrationID),
      methodID: input.methodID as Integration.MethodID,
      ...(input.label ? { label: input.label } : {}),
      ...this.locationQuery(),
    })
    return res.data
  }

  async commandStatus(integrationID: string, attemptID: string) {
    return this.client.integration.command.status({
      integrationID: asIntegrationID(integrationID),
      attemptID: attemptID as Integration.AttemptID,
      ...this.locationQuery(),
    })
  }

  async cancelCommand(integrationID: string, attemptID: string) {
    await this.client.integration.command.cancel({
      integrationID: asIntegrationID(integrationID),
      attemptID: attemptID as Integration.AttemptID,
      ...this.locationQuery(),
    })
  }

  async updateAccount(input: {
    readonly integrationID: string
    readonly accountKey: string
    readonly credentialID?: string | null
    readonly label?: string
    readonly enabled?: boolean
    readonly priority?: number
    readonly weight?: number
    readonly maxConcurrency?: number | null
  }) {
    if (input.label !== undefined && input.credentialID) {
      await this.client.credential.update({
        credentialID: input.credentialID as CredentialEntry["id"],
        label: input.label,
      })
    }
    const updated = await this.client.pool.account.update({
      integrationID: asIntegrationID(input.integrationID),
      accountKey: input.accountKey,
      ...this.locationQuery(),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.weight !== undefined ? { weight: input.weight } : {}),
      ...(input.maxConcurrency !== undefined ? { maxConcurrency: input.maxConcurrency } : {}),
    })
    this.scheduleSnapshotBroadcast(10)
    return updated
  }

  async removeAccount(credentialID: string) {
    await this.client.credential.remove({
      credentialID: credentialID as CredentialEntry["id"],
    })
    this.scheduleSnapshotBroadcast(10)
  }

  async refreshAccounts() {
    await this.client.location.reload()
    const snapshot = await this.fetchSnapshot()
    this.broadcast({ type: "snapshot", data: snapshot })
    return snapshot
  }

  async resetCooldownSafe(input: { readonly integrationID?: string; readonly accountKey?: string }) {
    await this.client.pool.reset({
      ...this.locationQuery(),
      ...(input.integrationID ? { integrationID: asIntegrationID(input.integrationID) } : {}),
      ...(input.accountKey ? { accountKey: input.accountKey } : {}),
      safeOnly: true,
    })
    this.scheduleSnapshotBroadcast(10)
  }

  async setPoolStrategy(input: { readonly integrationID?: string; readonly strategy: IntegrationPoolStrategy }) {
    await this.client.pool.strategy.set({
      ...this.locationQuery(),
      ...(input.integrationID ? { integrationID: asIntegrationID(input.integrationID) } : {}),
      strategy: asStrategy(input.strategy),
    })
    this.scheduleSnapshotBroadcast(10)
  }

  async fetchModels(options?: {
    readonly providerID?: string
    readonly includeDisconnected?: boolean
  }): Promise<DashboardModelsSummary> {
    const res = await this.client.model.status(
      {
        ...this.locationQuery(),
        ...(options?.providerID ? { providerID: asProviderID(options.providerID) } : {}),
        ...(options?.includeDisconnected !== undefined ? { includeDisconnected: options.includeDisconnected } : {}),
      },
      { signal: AbortSignal.timeout(10_000) },
    )
    return sanitizeModelsSummary(res.data, Date.now())
  }

  async probeModels(input: {
    readonly providerID?: string
    readonly modelID?: string
    readonly limit?: number
    readonly includeUnverifiedOnly?: boolean
  }) {
    const res = await this.client.model.probe(
      {
        ...this.locationQuery(),
        ...(input.providerID ? { providerID: asProviderID(input.providerID) } : {}),
        ...(input.modelID ? { modelID: asModelID(input.modelID) } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.includeUnverifiedOnly !== undefined ? { includeUnverifiedOnly: input.includeUnverifiedOnly } : {}),
      },
      { signal: AbortSignal.timeout(120_000) },
    )
    const now = Date.now()
    const summary = sanitizeModelsSummary(res.data.summary, now)
    this.pushLocalActivity({
      id: `mprobe_${now}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: now,
      kind: res.data.active > 0 ? "request_succeeded" : "request_failed",
      ...(input.providerID ? { integrationID: input.providerID } : {}),
      ...(input.modelID ? { modelID: input.modelID } : {}),
      outcome: res.data.active > 0 ? "success" : "failure",
      message: `Model probe checked ${res.data.probed} model(s): ${res.data.active} active, ${res.data.inactive} inactive`,
    })
    this.scheduleSnapshotBroadcast(10)
    return {
      probed: res.data.probed,
      active: res.data.active,
      inactive: res.data.inactive,
      results: res.data.results.map((r) => ({
        ...r,
        error: r.error ? redactSensitiveText(r.error) : null,
      })),
      summary,
    }
  }

  async selectDefaultModel(input: { readonly providerID: string; readonly modelID: string }) {
    const res = await this.client.model.selectDefault({
      ...this.locationQuery(),
      providerID: asProviderID(input.providerID),
      modelID: asModelID(input.modelID),
    })
    const summary = sanitizeModelsSummary(res.data, Date.now())
    this.pushLocalActivity({
      id: `mdef_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      kind: "account_updated",
      integrationID: input.providerID,
      modelID: input.modelID,
      message: `Default CLI model switched to ${input.providerID}/${input.modelID}`,
    })
    this.scheduleSnapshotBroadcast(10)
    return summary
  }
}
