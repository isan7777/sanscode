export * as IntegrationPoolState from "./pool-state.js"

import { and, eq, inArray } from "drizzle-orm"
import { Clock, Context, Deferred, Duration, Effect, Exit, Layer, Option, Schema, Semaphore } from "effect"
import { AIError } from "@opencode/ai/effect"
import { RequestExecutor } from "@opencode/ai/route"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Credential } from "../credential.js"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { Bus } from "../bus.js"
import { PublicMode } from "../public-mode.js"
import type { IntegrationConnection } from "./connection.js"
import { CredentialNotify } from "./credential-notify.js"
import { CurrentLease, type LeasedConnection } from "./lease-context.js"
import { IntegrationPoolAccountTable } from "./pool.sql.js"
import {
  AccountInfo,
  AccountPatch,
  AccountStatus,
  ActivityEntry,
  ActivityKind,
  CooldownScope,
  CooldownScopeType,
  Event,
  IntegrationSummary,
  Overview,
  Strategy,
} from "@opencode/schema/integration-pool"
import type { Credential as CredentialSchema } from "@opencode/schema/credential"
import { Integration as IntegrationSchema } from "@opencode/schema/integration"

export const DEFAULT_STRATEGY: Strategy = "least_loaded"
const KV_DEFAULT_STRATEGY = "pool:strategy:default"
const kvStrategyKey = (id: IntegrationSchema.ID) => `pool:strategy:${id}`
const kvScopedCooldownKey = (accountKey: string) => `pool:scoped:${accountKey}`
const DEFAULT_WAIT_TIMEOUT_MS = 30_000
const DEFAULT_QUOTA_COOLDOWN_MS = 300_000

export type FailureKind = "rate_limit" | "quota" | "auth" | "internal" | "transport" | "non_account"
export type { CooldownScopeType }

export interface ClassifiedFailure {
  readonly kind: FailureKind
  readonly retryAfterMs?: number
  readonly status?: number
  readonly message: string
  readonly modelID?: string
  readonly scopeType?: CooldownScopeType
  readonly scopeKey?: string
  readonly rateLimitRemainingRequests?: number
  readonly rateLimitRemainingTokens?: number
  readonly rateLimitResetAt?: number
}

export class PoolExhaustedError extends Schema.TaggedError<PoolExhaustedError>()("IntegrationPool.Exhausted", {
  integrationID: IntegrationSchema.ID,
  strategy: Strategy,
  reason: Schema.Literals(["no_accounts", "all_disabled", "all_failed", "cooldown", "busy"]),
  retryAfterMs: Schema.optional(Schema.Number),
  message: Schema.String,
}) {}

export interface Lease {
  readonly leaseID: string
  readonly integrationID: IntegrationSchema.ID
  readonly accountKey: string
  readonly modelID?: string
  readonly connection: IntegrationConnection.Info
  readonly ref: LeasedConnection
  readonly releaseSuccess: (usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
  }) => Effect.Effect<void>
  readonly releaseFailure: (failure: ClassifiedFailure) => Effect.Effect<void>
  readonly releaseNeutral: () => Effect.Effect<void>
}

export interface IntegrationSnapshot {
  readonly id: IntegrationSchema.ID
  readonly name: string
  readonly connections: ReadonlyArray<IntegrationConnection.Info>
}

export interface Interface {
  readonly acquireFromConnections: (input: {
    readonly integrationID: IntegrationSchema.ID
    readonly connections: ReadonlyArray<IntegrationConnection.Info>
    readonly loadConnections?: () => Effect.Effect<ReadonlyArray<IntegrationConnection.Info>>
    readonly sessionID?: string
    readonly modelID?: string
    readonly excludedAccountKeys?: ReadonlySet<string>
    readonly waitTimeoutMs?: number
  }) => Effect.Effect<Option.Option<Lease>, PoolExhaustedError>
  readonly withMiddleware: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly rateLimitMiddleware: RequestExecutor.HttpMiddleware
  readonly overviewFromIntegrations: (integrations: ReadonlyArray<IntegrationSnapshot>) => Effect.Effect<Overview>
  readonly summaryForIntegration: (integration: IntegrationSnapshot) => Effect.Effect<IntegrationSummary>
  readonly updateAccountFromConnections: (
    integration: IntegrationSnapshot,
    accountKey: string,
    patch: AccountPatch,
  ) => Effect.Effect<AccountInfo | undefined>
  readonly reset: (input?: {
    readonly integrationID?: IntegrationSchema.ID
    readonly accountKey?: string
  }) => Effect.Effect<void>
  readonly resetSafe: (
    integrations: ReadonlyArray<IntegrationSnapshot>,
    input?: {
      readonly integrationID?: IntegrationSchema.ID
      readonly accountKey?: string
    },
  ) => Effect.Effect<{
    readonly cleared: ReadonlyArray<string>
    readonly blocked: ReadonlyArray<{ readonly accountKey: string; readonly label: string; readonly reason: string }>
  }>
  readonly listActivity: (filter?: {
    readonly integrationID?: IntegrationSchema.ID
    readonly accountKey?: string
    readonly limit?: number
    readonly since?: number
  }) => Effect.Effect<ReadonlyArray<ActivityEntry>>
  readonly recordRetry: (input: {
    readonly integrationID: IntegrationSchema.ID
    readonly fromAccountKey: string
    readonly label?: string
    readonly modelID?: string
    readonly attempt: number
    readonly reason: string
    readonly retryAfterMs?: number
  }) => Effect.Effect<void>
  readonly setStrategy: (input: {
    readonly integrationID?: IntegrationSchema.ID
    readonly strategy: Strategy
  }) => Effect.Effect<void>
  readonly getStrategy: (integrationID?: IntegrationSchema.ID) => Effect.Effect<Strategy>
  readonly removeAccountState: (accountKey: string) => Effect.Effect<void>
  readonly recordRateLimitHeaders: (
    integrationID: IntegrationSchema.ID,
    accountKey: string,
    headers: unknown,
  ) => Effect.Effect<void>
  readonly hasHealthyAlternativeForConnections: (
    integrationID: IntegrationSchema.ID,
    connections: ReadonlyArray<IntegrationConnection.Info>,
    excludedAccountKeys: ReadonlySet<string>,
    modelID?: string,
  ) => Effect.Effect<{ readonly available: boolean; readonly nextCooldownMs?: number }>
  readonly peekPreferredFromConnections: (
    integrationID: IntegrationSchema.ID,
    connections: ReadonlyArray<IntegrationConnection.Info>,
    modelID?: string,
  ) => Effect.Effect<IntegrationConnection.Info | undefined>
  readonly secretsForConnection: (connection: IntegrationConnection.Info) => Effect.Effect<ReadonlyArray<string>>
  readonly classifyError: (error: unknown, secrets?: ReadonlyArray<string>, now?: number, modelID?: string) => ClassifiedFailure
  readonly sanitizeMessage: (message: string, secrets?: ReadonlyArray<string>) => string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/IntegrationPoolState") {}

type PersistedRow = typeof IntegrationPoolAccountTable.$inferSelect

interface AccountRuntime {
  inFlight: number
  sessions: Map<string, number>
  lastUsedAt?: number
}

interface IntegrationRuntime {
  cursor: number
  queued: number
  waiters: Set<Deferred.Deferred<void>>
}

const SECRET_QUERY_PARAMS = /(api[_-]?key|access[_-]?token|refresh[_-]?token|token|key|secret)=([^&\s"']+)/gi

export function maskAccountKey(accountKey: string): string {
  if (accountKey.startsWith("credential:")) {
    const id = accountKey.slice(11)
    if (id.length <= 12) return `credential:${id.slice(0, 4)}***`
    return `credential:${id.slice(0, 8)}...${id.slice(-4)}`
  }
  if (accountKey.startsWith("env:")) return accountKey
  return accountKey.length <= 12 ? accountKey : `${accountKey.slice(0, 6)}...${accountKey.slice(-4)}`
}

function modelScopeKey(modelID: string): string {
  return `model:${modelID.trim().toLowerCase()}`
}

function parseScopedCooldownsValue(raw: unknown): CooldownScope[] {
  if (!Array.isArray(raw)) return []
  const result: CooldownScope[] = []
  for (const item of raw) {
    const decoded = Schema.decodeUnknownOption(CooldownScope)(item)
    if (Option.isSome(decoded)) result.push(decoded.value)
  }
  return result
}

function extractRetryAfterFromMessage(message: string): number | undefined {
  const retryMatch = /(?:please\s+)?(?:retry|try\s+again)\s+(?:in|after)\s+([^.,;\n]+)/i.exec(message)
  if (!retryMatch?.[1]) return undefined
  const spanMatch =
    /^((?:\d+(?:\.\d+)?\s*(?:milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?=\d|[^a-z]|$)\s*)+)/i.exec(
      retryMatch[1].trim(),
    )
  if (!spanMatch?.[1]) return undefined
  let totalMs = 0
  let matched = false
  for (const part of spanMatch[1].matchAll(
    /(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?=\d|[^a-z]|$)/gi,
  )) {
    matched = true
    const amount = Number(part[1])
    const unit = part[2]!.toLowerCase()
    if (unit.startsWith("ms") || unit.startsWith("millisec") || unit.startsWith("msec")) totalMs += amount
    else if (unit.startsWith("s")) totalMs += amount * 1_000
    else if (unit.startsWith("m")) totalMs += amount * 60_000
    else if (unit.startsWith("h")) totalMs += amount * 3_600_000
    else if (unit.startsWith("d")) totalMs += amount * 86_400_000
  }
  if (!matched || !Number.isFinite(totalMs) || totalMs <= 0) return undefined
  return Math.ceil(totalMs)
}

const GENERIC_MODEL_WORDS = new Set(["the", "a", "an", "this", "that", "your", "requested", "selected", "unknown"])

function extractFailureScope(input: {
  readonly kind: FailureKind
  readonly message: string
  readonly modelID?: string
}): { readonly scopeType: CooldownScopeType; readonly scopeKey: string } {
  if (input.kind === "auth" || input.kind === "non_account") {
    return { scopeType: "account", scopeKey: "account" }
  }

  const explicitModel =
    /\bfor model\s+[`"']?([a-z0-9][a-z0-9._:/-]{1,79})[`"']?/i.exec(input.message)?.[1] ??
    /\bmodel\s+[`"']?([a-z0-9][a-z0-9._:/-]{1,79})[`"']?\s+(?:is|has|rate|quota|limit|overload|unavailable)/i.exec(
      input.message,
    )?.[1] ??
    /\b([a-z0-9][a-z0-9._-]{2,79})\s+is currently experiencing high demand/i.exec(input.message)?.[1]

  if (explicitModel && !GENERIC_MODEL_WORDS.has(explicitModel.toLowerCase())) {
    const cleanModel = explicitModel.replace(/[.,;:!?]+$/, "")
    // Only treat single-character placeholders like "X" as model-scoped if caller supplied an explicit modelID.
    if (cleanModel.length >= 2 || input.modelID) {
      return { scopeType: "model", scopeKey: modelScopeKey(cleanModel) }
    }
  }

  // Server overload (503 high demand / at capacity) on a known model scopes cleanly to that model so
  // other models on the same account remain immediately usable.
  if (input.modelID && input.kind === "internal") {
    return { scopeType: "model", scopeKey: modelScopeKey(input.modelID) }
  }

  if (input.modelID && input.kind === "rate_limit" && /\b(?:for|on)\s+(?:this\s+)?model\b/i.test(input.message)) {
    return { scopeType: "model", scopeKey: modelScopeKey(input.modelID) }
  }

  const quotaPoolMatch =
    /\b(?:quota[_\s-]?pool|quota[_\s-]?metric|org(?:anization)?)\s*[:=]\s*[`"']?([a-z0-9][a-z0-9._:/-]{2,79})[`"']?/i.exec(
      input.message,
    )?.[1]
  if (quotaPoolMatch && !GENERIC_MODEL_WORDS.has(quotaPoolMatch.toLowerCase())) {
    return { scopeType: "quota_pool", scopeKey: `quota_pool:${quotaPoolMatch.toLowerCase()}` }
  }

  const projectMatch =
    /\b(?:projects\/|project(?:\s+id)?[:=]\s*)[`"']?([a-z0-9][a-z0-9._-]{2,79})[`"']?/i.exec(input.message)?.[1]
  if (projectMatch && !GENERIC_MODEL_WORDS.has(projectMatch.toLowerCase())) {
    return { scopeType: "project", scopeKey: `project:${projectMatch.toLowerCase()}` }
  }

  return { scopeType: "account", scopeKey: "account" }
}

function formatWaitDuration(ms: number): string {
  if (ms <= 0) return "0s"
  if (ms < 1_000) return `${Math.ceil(ms)}ms`
  const totalSeconds = Math.ceil(ms / 1_000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  const remSeconds = totalSeconds % 60
  if (totalMinutes < 60) return remSeconds > 0 ? `${totalMinutes}m${remSeconds}s` : `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  return remMinutes > 0 ? `${hours}h${remMinutes}m` : `${hours}h`
}

export function connectionAccountKey(connection: IntegrationConnection.Info): string {
  return connection.type === "credential" ? `credential:${connection.id}` : `env:${connection.name}`
}

export function sanitizeMessage(message: string, secrets: ReadonlyArray<string> = []): string {
  let clean = message
  for (const secret of secrets) {
    if (secret.length >= 4) clean = clean.replaceAll(secret, "[REDACTED]")
  }
  clean = clean
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(
      /\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|AQ\.[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{10,}|gh[pou]_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
      "[REDACTED]",
    )
    .replace(SECRET_QUERY_PARAMS, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
  if (clean.length <= 500) return clean
  return `${clean.slice(0, 497)}...`
}

const SECRET_HINT_VALUE = /^(sk-|AIza|AQ\.|eyJ|gh[pou]_|glpat-|Bearer\s|Basic\s)/i

function extractSafeEmailHint(metadata?: Record<string, unknown>): string | undefined {
  if (!metadata) return undefined
  for (const key of ["email", "accountEmail", "userEmail", "mail", "accountName", "username", "user"]) {
    const val = metadata[key]
    if (typeof val !== "string") continue
    const trimmed = val.trim()
    if (!trimmed || trimmed.length > 160 || SECRET_HINT_VALUE.test(trimmed)) continue
    return sanitizeMessage(trimmed)
  }
  return undefined
}

function evaluateResetPolicy(input: {
  readonly status: AccountStatus
  readonly cooldownUntil: number | null
  readonly scopedCooldowns: ReadonlyArray<CooldownScope>
  readonly now: number
}): { readonly safeToReset: boolean; readonly resetPolicyReason: string } {
  if (input.status === "auth_error") {
    return {
      safeToReset: false,
      resetPolicyReason: "Requires re-authentication with provider credentials; health reset alone cannot fix auth_error.",
    }
  }
  const activeAccountRemaining = input.cooldownUntil !== null ? Math.max(0, input.cooldownUntil - input.now) : 0
  const maxScopedRemaining = input.scopedCooldowns.reduce(
    (max, s) => Math.max(max, Math.max(0, s.cooldownUntil - input.now)),
    0,
  )
  const activeRemaining = Math.max(activeAccountRemaining, maxScopedRemaining)
  if (input.status === "quota_exceeded" && activeRemaining > 0) {
    return {
      safeToReset: false,
      resetPolicyReason: `Provider quota limit active (${formatWaitDuration(activeRemaining)} remaining); resetting violates provider quota policy.`,
    }
  }
  if (
    (input.status === "rate_limited" && activeRemaining > 60_000) ||
    input.scopedCooldowns.some((s) => (s.kind === "quota" || s.kind === "rate_limit") && s.cooldownUntil - input.now > 60_000)
  ) {
    return {
      safeToReset: false,
      resetPolicyReason: `Upstream provider rate-limit window active (${formatWaitDuration(activeRemaining)} remaining); wait for expiry or use another account.`,
    }
  }
  if (activeRemaining > 0) {
    return {
      safeToReset: true,
      resetPolicyReason: `Safe to reset transient local backoff (${formatWaitDuration(activeRemaining)} remaining).`,
    }
  }
  return {
    safeToReset: true,
    resetPolicyReason: "No active provider-enforced cooldown.",
  }
}

function parseStrategy(value: unknown): Strategy | undefined {
  if (value === "least_loaded" || value === "round_robin" || value === "priority") return value
  return undefined
}

function parseDurationToMs(raw: string, now: number): number | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  if (Number.isFinite(num)) {
    if (num > 1_000_000_000_000) return num
    if (num > 1_000_000_000) return num * 1000
    return now + Math.max(0, Math.ceil(num * 1000))
  }
  let totalMs = 0
  let matched = false
  for (const match of trimmed.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi)) {
    matched = true
    const amount = Number(match[1])
    const unit = match[2]!.toLowerCase()
    if (unit === "ms") totalMs += amount
    else if (unit === "s") totalMs += amount * 1000
    else if (unit === "m") totalMs += amount * 60_000
    else if (unit === "h") totalMs += amount * 3_600_000
  }
  if (matched) return now + Math.ceil(totalMs)
  const parsed = Date.parse(trimmed)
  if (!Number.isNaN(parsed)) return parsed
  return undefined
}

function normalizeHeaderEntries(input: unknown): Array<[string, string]> {
  if (!input || typeof input !== "object") return []
  if (input instanceof Headers) {
    const entries: Array<[string, string]> = []
    input.forEach((value, key) => entries.push([key.toLowerCase(), value]))
    return entries
  }
  if (Symbol.iterator in input && typeof (input as Iterable<unknown>)[Symbol.iterator] === "function") {
    const entries: Array<[string, string]> = []
    for (const item of input as Iterable<unknown>) {
      if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string") {
        entries.push([item[0].toLowerCase(), item[1]])
      }
    }
    if (entries.length > 0) return entries
  }
  const entries: Array<[string, string]> = []
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string") entries.push([key.toLowerCase(), value])
    else if (Array.isArray(value) && typeof value[0] === "string") entries.push([key.toLowerCase(), value[0]])
  }
  return entries
}

export function extractRateLimitInfo(headersInput: unknown, now: number) {
  const entries = normalizeHeaderEntries(headersInput)
  if (entries.length === 0) return undefined
  const map = new Map(entries)
  const remainingReqRaw =
    map.get("x-ratelimit-remaining-requests") ??
    map.get("anthropic-ratelimit-requests-remaining") ??
    map.get("x-ratelimit-remaining")
  const remainingTokRaw =
    map.get("x-ratelimit-remaining-tokens") ?? map.get("anthropic-ratelimit-tokens-remaining")
  const resetRaw =
    map.get("x-ratelimit-reset-requests") ??
    map.get("anthropic-ratelimit-requests-reset") ??
    map.get("x-ratelimit-reset")

  const remainingRequests =
    remainingReqRaw !== undefined && Number.isFinite(Number(remainingReqRaw))
      ? Math.max(0, Math.floor(Number(remainingReqRaw)))
      : undefined
  const remainingTokens =
    remainingTokRaw !== undefined && Number.isFinite(Number(remainingTokRaw))
      ? Math.max(0, Math.floor(Number(remainingTokRaw)))
      : undefined
  const resetAt = resetRaw !== undefined ? parseDurationToMs(resetRaw, now) : undefined

  if (remainingRequests === undefined && remainingTokens === undefined && resetAt === undefined) return undefined
  return { remainingRequests, remainingTokens, resetAt }
}

function extractNumericStatus(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined
  if ("status" in value && typeof (value as { status?: unknown }).status === "number") {
    return (value as { status: number }).status
  }
  if ("http" in value && value.http && typeof value.http === "object" && "status" in value.http) {
    const status = (value.http as { status?: unknown }).status
    if (typeof status === "number") return status
  }
  return undefined
}

function classifyErrorBase(error: unknown, secrets: ReadonlyArray<string>, now: number): ClassifiedFailure {
  if (error instanceof AIError) {
    const reason = error.reason
    const status = extractNumericStatus(reason)
    const clean = sanitizeMessage(error.message, secrets)
    switch (reason._tag) {
      case "RateLimit": {
        const rateLimit = reason.rateLimit
        const remReq =
          rateLimit?.remaining?.requests !== undefined && Number.isFinite(Number(rateLimit.remaining.requests))
            ? Number(rateLimit.remaining.requests)
            : undefined
        const remTok =
          rateLimit?.remaining?.tokens !== undefined && Number.isFinite(Number(rateLimit.remaining.tokens))
            ? Number(rateLimit.remaining.tokens)
            : undefined
        const retryAfterMs = reason.retryAfterMs ?? extractRetryAfterFromMessage(clean)
        const resetAt = retryAfterMs !== undefined ? now + Math.max(0, retryAfterMs) : undefined
        return {
          kind: "rate_limit",
          retryAfterMs,
          status: status ?? 429,
          message: clean,
          rateLimitRemainingRequests: remReq ?? 0,
          rateLimitRemainingTokens: remTok,
          rateLimitResetAt: resetAt,
        }
      }
      case "QuotaExceeded":
        return {
          kind: "quota",
          retryAfterMs: reason.retryAfterMs ?? extractRetryAfterFromMessage(clean),
          status: status ?? 402,
          message: clean,
        }
      case "Authentication":
        return { kind: "auth", status: status ?? 401, message: clean }
      case "ProviderInternal":
        return {
          kind: "internal",
          retryAfterMs: reason.retryAfterMs ?? extractRetryAfterFromMessage(clean),
          status: status ?? 500,
          message: clean,
        }
      case "Transport":
      case "Timeout":
        return { kind: "transport", status, message: clean }
      case "InvalidRequest":
      case "ContentPolicy":
      case "UnknownProvider":
      case "UnsupportedOperation":
      case "InvalidProviderOutput": {
        if (status === 401 || status === 403) return { kind: "auth", status, message: clean }
        if (status === 402) return { kind: "quota", retryAfterMs: extractRetryAfterFromMessage(clean), status, message: clean }
        if (status === 429) return { kind: "rate_limit", retryAfterMs: extractRetryAfterFromMessage(clean), status, message: clean }
        if (status !== undefined && status >= 500)
          return { kind: "internal", retryAfterMs: extractRetryAfterFromMessage(clean), status, message: clean }
        return { kind: "non_account", status, message: clean }
      }
    }
  }

  if (error && typeof error === "object") {
    const tag = "_tag" in error ? (error as { _tag?: unknown })._tag : undefined
    const msg = error instanceof Error ? error.message : String(error)
    const clean = sanitizeMessage(msg, secrets)
    const status = extractNumericStatus(error)

    if (tag === "Integration.Authorization" || tag === "Integration.AuthorizationError" || tag === "Integration.OAuthError") {
      return { kind: "auth", status: status ?? 401, message: clean }
    }
    if (tag === "AISDK.InitError") {
      const cause = "cause" in error ? (error as { cause?: unknown }).cause : undefined
      if (cause && cause !== error) {
        const inner = classifyErrorBase(cause, secrets, now)
        if (inner.kind !== "non_account") return inner
      }
      if (/unsupported package/i.test(clean)) return { kind: "non_account", message: clean }
      if (/401|403|unauthoriz|invalid.*key|authentication|expired|revoked/i.test(clean)) {
        return { kind: "auth", status: 401, message: clean }
      }
      return { kind: "transport", message: clean }
    }
    if (tag === "Generate.ProviderRequestError") {
      const reason = "reason" in error ? (error as { reason?: unknown }).reason : undefined
      const retryAfterMs =
        "retryAfterMs" in error && typeof (error as { retryAfterMs?: unknown }).retryAfterMs === "number"
          ? (error as { retryAfterMs: number }).retryAfterMs
          : extractRetryAfterFromMessage(clean)
      if (reason === "rate_limit") return { kind: "rate_limit", status: status ?? 429, retryAfterMs, message: clean }
      if (reason === "quota") return { kind: "quota", status: status ?? 402, retryAfterMs, message: clean }
      if (reason === "auth") return { kind: "auth", status: status ?? 401, message: clean }
      if (reason === "internal" || reason === "provider") return { kind: "internal", status, retryAfterMs, message: clean }
      if (reason === "transport" || reason === "timeout") return { kind: "transport", status, message: clean }
      return { kind: "non_account", status, message: clean }
    }
    if (error instanceof Error && (error.name === "AbortError" || tag === "SessionRunner.Interrupted")) {
      return { kind: "non_account", message: clean }
    }
    if (status === 401 || status === 403) return { kind: "auth", status, message: clean }
    if (status === 402) return { kind: "quota", retryAfterMs: extractRetryAfterFromMessage(clean), status, message: clean }
    if (status === 429) return { kind: "rate_limit", retryAfterMs: extractRetryAfterFromMessage(clean), status, message: clean }
    if (status !== undefined && status >= 500)
      return { kind: "internal", retryAfterMs: extractRetryAfterFromMessage(clean), status, message: clean }
    return { kind: "non_account", status, message: clean }
  }

  return { kind: "non_account", message: sanitizeMessage(String(error), secrets) }
}

export function classifyError(
  error: unknown,
  secrets: ReadonlyArray<string> = [],
  now = Date.now(),
  modelID?: string,
): ClassifiedFailure {
  const base = classifyErrorBase(error, secrets, now)
  if (base.kind === "non_account") return base
  const scope =
    base.scopeType && base.scopeKey
      ? { scopeType: base.scopeType, scopeKey: base.scopeKey }
      : extractFailureScope({ kind: base.kind, message: base.message, modelID: base.modelID ?? modelID })
  return {
    ...base,
    ...(base.modelID ?? modelID ? { modelID: base.modelID ?? modelID } : {}),
    scopeType: scope.scopeType,
    scopeKey: scope.scopeKey,
  }
}

function statusFromErrorKind(kind: string | null | undefined, statusOverride?: string | null): AccountStatus {
  if (statusOverride === "auth_error") return "auth_error"
  if (statusOverride === "quota_exceeded" || kind === "quota") return "quota_exceeded"
  if (kind === "rate_limit") return "rate_limited"
  return "cooldown"
}

function computeStatus(
  row: {
    readonly enabled: boolean
    readonly maxConcurrency: number | null
    readonly cooldownUntil: number | null
    readonly statusOverride: string | null
    readonly lastErrorCode: string | null
  },
  inFlight: number,
  connection: IntegrationConnection.Info,
  now: number,
): AccountStatus {
  if (!row.enabled) return "disabled"
  if (row.statusOverride === "auth_error") return "auth_error"
  if (row.statusOverride === "quota_exceeded" && (row.cooldownUntil === null || row.cooldownUntil > now)) {
    return "quota_exceeded"
  }
  if (row.cooldownUntil !== null && row.cooldownUntil > now) {
    return statusFromErrorKind(row.lastErrorCode, row.statusOverride)
  }
  if (connection.type === "env" && !process.env[connection.name]) return "unavailable"
  if (row.maxConcurrency !== null && inFlight >= row.maxConcurrency) return "busy"
  return "ready"
}

interface CandidateView {
  readonly index: number
  readonly info: AccountInfo
  readonly connection: IntegrationConnection.Info
  readonly statusOverride: string | null
  readonly effectiveLastUsedAt: number
  readonly requestStatus: AccountStatus
  readonly requestCooldownUntil: number | null
  readonly requestErrorMessage: string | null
  readonly requestScope?: CooldownScope
}

function matchingScopedCooldown(
  scoped: ReadonlyArray<CooldownScope>,
  modelID: string | undefined,
  now: number,
): CooldownScope | undefined {
  const modelKey = modelID ? modelScopeKey(modelID) : undefined
  const active = scoped.filter((item) => {
    if (item.cooldownUntil <= now) return false
    if (item.scopeType === "model") {
      return modelKey !== undefined && item.scopeKey === modelKey
    }
    return true
  })
  if (active.length === 0) return undefined
  return active.toSorted((a, b) => b.cooldownUntil - a.cooldownUntil)[0]
}

function headroomScore(view: CandidateView, now: number): number | undefined {
  const rem = view.info.rateLimitRemainingRequests
  if (rem === null) return undefined
  if (view.info.rateLimitResetAt !== null && view.info.rateLimitResetAt <= now) return undefined
  return rem
}

function isRateExhaustedHint(view: CandidateView, now: number): number {
  const rem = headroomScore(view, now)
  return rem !== undefined && rem <= 0 ? 1 : 0
}

function compareLeastLoaded(a: CandidateView, b: CandidateView, cursor: number, total: number, now: number): number {
  const loadA = a.info.inFlight / Math.max(1, a.info.weight)
  const loadB = b.info.inFlight / Math.max(1, b.info.weight)
  if (loadA !== loadB) return loadA - loadB

  const exhA = isRateExhaustedHint(a, now)
  const exhB = isRateExhaustedHint(b, now)
  if (exhA !== exhB) return exhA - exhB

  if (a.info.priority !== b.info.priority) {
    return b.info.priority - a.info.priority
  }

  const headA = headroomScore(a, now)
  const headB = headroomScore(b, now)
  if (headA !== undefined && headB !== undefined && headA !== headB) {
    return headB - headA
  }

  if (a.effectiveLastUsedAt !== b.effectiveLastUsedAt) {
    return a.effectiveLastUsedAt - b.effectiveLastUsedAt
  }

  if (a.info.consecutiveFailures !== b.info.consecutiveFailures) {
    return a.info.consecutiveFailures - b.info.consecutiveFailures
  }

  const distA = (a.index - cursor + total) % total
  const distB = (b.index - cursor + total) % total
  return distA - distB
}

function comparePriority(a: CandidateView, b: CandidateView, cursor: number, total: number, now: number): number {
  if (a.info.priority !== b.info.priority) return b.info.priority - a.info.priority

  const exhA = isRateExhaustedHint(a, now)
  const exhB = isRateExhaustedHint(b, now)
  if (exhA !== exhB) return exhA - exhB

  const loadA = a.info.inFlight / Math.max(1, a.info.weight)
  const loadB = b.info.inFlight / Math.max(1, b.info.weight)
  if (loadA !== loadB) return loadA - loadB

  if (a.info.consecutiveFailures !== b.info.consecutiveFailures) {
    return a.info.consecutiveFailures - b.info.consecutiveFailures
  }

  if (a.effectiveLastUsedAt !== b.effectiveLastUsedAt) {
    return a.effectiveLastUsedAt - b.effectiveLastUsedAt
  }

  const distA = (a.index - cursor + total) % total
  const distB = (b.index - cursor + total) % total
  return distA - distB
}

function selectCandidate(
  ready: ReadonlyArray<CandidateView>,
  strategy: Strategy,
  cursor: number,
  total: number,
  now: number,
): CandidateView | undefined {
  if (ready.length === 0) return undefined
  if (strategy === "round_robin") {
    return ready.toSorted((a, b) => ((a.index - cursor + total) % total) - ((b.index - cursor + total) % total))[0]
  }
  if (strategy === "priority") {
    return ready.toSorted((a, b) => comparePriority(a, b, cursor, total, now))[0]
  }
  return ready.toSorted((a, b) => compareLeastLoaded(a, b, cursor, total, now))[0]
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const credentials = yield* Credential.Service
    const kv = yield* KV.Service
    const bus = yield* Bus.Service
    const layerContext = yield* Effect.context<PublicMode.Service>()
    const runLayerFork = Effect.runForkWith(layerContext)

    const mutex = Semaphore.makeUnsafe(1)
    const accountRuntimes = new Map<string, AccountRuntime>()
    const integrationRuntimes = new Map<string, IntegrationRuntime>()
    const strategyCache = new Map<string, Strategy>()
    const scopedCooldownsCache = new Map<string, Map<string, CooldownScope>>()
    const accountIntegrationMap = new Map<string, IntegrationSchema.ID>()
    const lastSelectedAccount = new Map<
      string,
      { readonly accountKey: string; readonly maskedAccountID: string; readonly label: string }
    >()
    const activeCooldownMarkers = new Map<
      string,
      {
        readonly integrationID: IntegrationSchema.ID
        readonly accountKey: string
        readonly label: string
        readonly scopeType: CooldownScopeType
        readonly scopeKey: string
        readonly until: number
      }
    >()
    const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const activityBuffer: ActivityEntry[] = []
    let activitySeq = 0
    const MAX_ACTIVITY_ENTRIES = 1_000

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const timer of expiryTimers.values()) clearTimeout(timer)
        expiryTimers.clear()
      }),
    )

    const connectionLabel = (connection: IntegrationConnection.Info) =>
      connection.type === "credential" ? connection.label : connection.name

    const poolInFlightCount = (integrationID: IntegrationSchema.ID) => {
      let total = 0
      for (const [accKey, intID] of accountIntegrationMap.entries()) {
        if (intID === integrationID) total += accountRuntimes.get(accKey)?.inFlight ?? 0
      }
      return total
    }

    const recordActivity = (input: {
      readonly kind: ActivityKind
      readonly timestamp?: number
      readonly integrationID?: IntegrationSchema.ID
      readonly accountKey?: string
      readonly label?: string
      readonly modelID?: string
      readonly status?: AccountStatus
      readonly outcome?: "success" | "failure"
      readonly durationMs?: number
      readonly inputTokens?: number
      readonly outputTokens?: number
      readonly activeInFlight?: number
      readonly poolInFlight?: number
      readonly retryAfterMs?: number
      readonly cooldownUntil?: number
      readonly scopeType?: CooldownScopeType
      readonly scopeKey?: string
      readonly errorKind?: string
      readonly attempt?: number
      readonly strategy?: Strategy
      readonly fromAccount?: string
      readonly toAccount?: string
      readonly rateLimitRemainingRequests?: number | null
      readonly rateLimitRemainingTokens?: number | null
      readonly reason?: string
      readonly message?: string
    }) =>
      Effect.gen(function* () {
        const timestamp = input.timestamp ?? (yield* Clock.currentTimeMillis)
        const maskedAccountID = input.accountKey ? maskAccountKey(input.accountKey) : undefined
        const entry = ActivityEntry.make({
          id: `pact_${timestamp}_${++activitySeq}`,
          timestamp,
          kind: input.kind,
          ...(input.integrationID !== undefined ? { integrationID: input.integrationID } : {}),
          ...(input.accountKey !== undefined ? { accountKey: input.accountKey } : {}),
          ...(maskedAccountID !== undefined ? { maskedAccountID } : {}),
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.modelID !== undefined ? { modelID: input.modelID } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
          ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
          ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
          ...(input.activeInFlight !== undefined ? { activeInFlight: input.activeInFlight } : {}),
          ...(input.poolInFlight !== undefined ? { poolInFlight: input.poolInFlight } : {}),
          ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
          ...(input.cooldownUntil !== undefined ? { cooldownUntil: input.cooldownUntil } : {}),
          ...(input.scopeType !== undefined ? { scopeType: input.scopeType } : {}),
          ...(input.scopeKey !== undefined ? { scopeKey: input.scopeKey } : {}),
          ...(input.errorKind !== undefined ? { errorKind: input.errorKind } : {}),
          ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
          ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
          ...(input.fromAccount !== undefined ? { fromAccount: input.fromAccount } : {}),
          ...(input.toAccount !== undefined ? { toAccount: input.toAccount } : {}),
          ...(input.rateLimitRemainingRequests !== undefined
            ? { rateLimitRemainingRequests: input.rateLimitRemainingRequests }
            : {}),
          ...(input.rateLimitRemainingTokens !== undefined
            ? { rateLimitRemainingTokens: input.rateLimitRemainingTokens }
            : {}),
          ...(input.reason !== undefined ? { reason: sanitizeMessage(input.reason) } : {}),
          ...(input.message !== undefined ? { message: sanitizeMessage(input.message) } : {}),
        })
        activityBuffer.push(entry)
        if (activityBuffer.length > MAX_ACTIVITY_ENTRIES) {
          activityBuffer.splice(0, activityBuffer.length - MAX_ACTIVITY_ENTRIES)
        }
        yield* bus.publish(Event.Activity, { entry })
      })

    const getScopedMap = Effect.fnUntraced(function* (accountKey: string, now: number) {
      let map = scopedCooldownsCache.get(accountKey)
      if (!map) {
        const stored = parseScopedCooldownsValue(yield* kv.get(kvScopedCooldownKey(accountKey)))
        map = new Map(stored.map((item) => [item.scopeKey, item]))
        scopedCooldownsCache.set(accountKey, map)
      }
      let pruned = false
      for (const [scopeKey, entry] of map.entries()) {
        if (entry.cooldownUntil <= now) {
          map.delete(scopeKey)
          pruned = true
        }
      }
      if (pruned && !(yield* PublicMode.isEnabled())) {
        yield* kv.set(kvScopedCooldownKey(accountKey), Array.from(map.values())).pipe(Effect.ignore)
      }
      return map
    })

    const setScopedCooldown = Effect.fnUntraced(function* (accountKey: string, entry: CooldownScope, now: number) {
      const map = yield* getScopedMap(accountKey, now)
      map.set(entry.scopeKey, entry)
      if (!(yield* PublicMode.isEnabled())) {
        yield* kv.set(kvScopedCooldownKey(accountKey), Array.from(map.values())).pipe(Effect.ignore)
      }
    })

    const clearScopedCooldown = Effect.fnUntraced(function* (accountKey: string, scopeKey?: string) {
      if (scopeKey === undefined) {
        scopedCooldownsCache.delete(accountKey)
        if (!(yield* PublicMode.isEnabled())) {
          yield* kv.set(kvScopedCooldownKey(accountKey), []).pipe(Effect.ignore)
        }
        return
      }
      const map = scopedCooldownsCache.get(accountKey)
      if (map) {
        map.delete(scopeKey)
        if (!(yield* PublicMode.isEnabled())) {
          yield* kv.set(kvScopedCooldownKey(accountKey), Array.from(map.values())).pipe(Effect.ignore)
        }
      } else if (!(yield* PublicMode.isEnabled())) {
        const stored = parseScopedCooldownsValue(yield* kv.get(kvScopedCooldownKey(accountKey)))
        if (stored.some((item) => item.scopeKey === scopeKey)) {
          const next = stored.filter((item) => item.scopeKey !== scopeKey)
          scopedCooldownsCache.set(accountKey, new Map(next.map((item) => [item.scopeKey, item])))
          yield* kv.set(kvScopedCooldownKey(accountKey), next).pipe(Effect.ignore)
        }
      }
    })

    const getIntegrationRuntime = (integrationID: string): IntegrationRuntime => {
      let rt = integrationRuntimes.get(integrationID)
      if (!rt) {
        rt = { cursor: 0, queued: 0, waiters: new Set() }
        integrationRuntimes.set(integrationID, rt)
      }
      return rt
    }

    const getAccountRuntime = (accountKey: string): AccountRuntime => {
      let rt = accountRuntimes.get(accountKey)
      if (!rt) {
        rt = { inFlight: 0, sessions: new Map() }
        accountRuntimes.set(accountKey, rt)
      }
      return rt
    }

    const wakeWaiters = (integrationID: string) => {
      const rt = integrationRuntimes.get(integrationID)
      if (!rt || rt.waiters.size === 0) return
      const pending = Array.from(rt.waiters)
      rt.waiters.clear()
      for (const waiter of pending) {
        Deferred.doneUnsafe(waiter, Exit.void)
      }
    }

    const readDefaultStrategy = Effect.fnUntraced(function* () {
      const cached = strategyCache.get(KV_DEFAULT_STRATEGY)
      if (cached) return cached
      const stored = parseStrategy(yield* kv.get(KV_DEFAULT_STRATEGY))
      const resolved = stored ?? DEFAULT_STRATEGY
      strategyCache.set(KV_DEFAULT_STRATEGY, resolved)
      return resolved
    })

    const getStrategy = Effect.fn("IntegrationPoolState.getStrategy")(function* (integrationID?: IntegrationSchema.ID) {
      if (integrationID) {
        const key = kvStrategyKey(integrationID)
        const cached = strategyCache.get(key)
        if (cached) return cached
        const stored = parseStrategy(yield* kv.get(key))
        if (stored) {
          strategyCache.set(key, stored)
          return stored
        }
      }
      return yield* readDefaultStrategy()
    })

    const persistedRowsMap = Effect.fnUntraced(function* (integrationID: IntegrationSchema.ID) {
      const rows = yield* db
        .select()
        .from(IntegrationPoolAccountTable)
        .where(eq(IntegrationPoolAccountTable.integration_id, integrationID))
        .all()
        .pipe(Effect.orDie)
      return new Map<string, PersistedRow>(rows.map((row) => [row.account_key, row]))
    })

    const upsertDefaults = Effect.fnUntraced(function* (
      integrationID: IntegrationSchema.ID,
      accountKey: string,
    ) {
      if (yield* PublicMode.isEnabled()) return undefined
      const existing = yield* db
        .select()
        .from(IntegrationPoolAccountTable)
        .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
        .get()
        .pipe(Effect.orDie)
      if (existing) return existing
      const now = Date.now()
      yield* db
        .insert(IntegrationPoolAccountTable)
        .values({
          account_key: accountKey,
          integration_id: integrationID,
          enabled: true,
          priority: 0,
          weight: 1,
          time_created: now,
          time_updated: now,
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      return yield* db
        .select()
        .from(IntegrationPoolAccountTable)
        .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
        .get()
        .pipe(Effect.orDie)
    })

    const secretsForConnection = Effect.fn("IntegrationPoolState.secretsForConnection")(function* (
      connection: IntegrationConnection.Info,
    ) {
      if (connection.type === "env") {
        const val = process.env[connection.name]
        return val ? [val] : []
      }
      const entry = yield* credentials.get(connection.id)
      if (!entry) return []
      if (entry.value.type === "key") return [entry.value.key]
      if (entry.value.type === "oauth") return [entry.value.access, entry.value.refresh]
      return []
    })

    const buildAccountViews = Effect.fnUntraced(function* (
      integrationID: IntegrationSchema.ID,
      connections: ReadonlyArray<IntegrationConnection.Info>,
      now: number,
      modelID?: string,
    ) {
      const [persisted, storedCredentials] = yield* Effect.all([
        persistedRowsMap(integrationID),
        credentials.list(integrationID),
      ])
      const credMap = new Map(storedCredentials.map((c) => [c.id, c]))
      const queuedForIntegration = integrationRuntimes.get(integrationID)?.queued ?? 0
      const views: CandidateView[] = []

      for (let index = 0; index < connections.length; index++) {
        const connection = connections[index]!
        const accountKey = connectionAccountKey(connection)
        const row = persisted.get(accountKey)
        const runtime = accountRuntimes.get(accountKey)
        const inFlight = runtime?.inFlight ?? 0
        const activeSessions = runtime?.sessions.size ?? 0

        const cooldownExpired = row?.cooldown_until != null && row.cooldown_until <= now
        const enabled = row?.enabled ?? true
        const priority = row?.priority ?? 0
        const weight = Math.max(1, row?.weight ?? 1)
        const maxConcurrency = row?.max_concurrency ?? null
        const cooldownUntil = cooldownExpired ? null : (row?.cooldown_until ?? null)
        const statusOverride =
          cooldownExpired && row?.status_override === "quota_exceeded" ? null : (row?.status_override ?? null)
        const lastErrorCode = cooldownExpired && statusOverride === null ? null : (row?.last_error_code ?? null)
        const lastErrorMessage =
          cooldownExpired && statusOverride === null ? null : (row?.last_error_message ?? null)

        const scopedMap = yield* getScopedMap(accountKey, now)
        const activeScoped = Array.from(scopedMap.values()).toSorted((a, b) => a.scopeKey.localeCompare(b.scopeKey))

        const status = computeStatus(
          { enabled, maxConcurrency, cooldownUntil, statusOverride, lastErrorCode },
          inFlight,
          connection,
          now,
        )

        const matchedScoped = matchingScopedCooldown(activeScoped, modelID, now)
        const requestStatus: AccountStatus =
          status === "ready" && matchedScoped !== undefined ? statusFromErrorKind(matchedScoped.kind) : status
        const requestCooldownUntil =
          cooldownUntil !== null && matchedScoped !== undefined
            ? Math.max(cooldownUntil, matchedScoped.cooldownUntil)
            : (cooldownUntil ?? matchedScoped?.cooldownUntil ?? null)
        const requestErrorMessage = matchedScoped?.message ?? lastErrorMessage

        const isEnv = connection.type === "env"
        const storedCred = connection.type === "credential" ? credMap.get(connection.id) : undefined
        const resolvedLabel = connection.type === "credential" ? (storedCred?.label ?? connection.label) : connection.name
        const emailHint = extractSafeEmailHint(storedCred?.value.metadata)
        const resetPolicy = evaluateResetPolicy({ status, cooldownUntil, scopedCooldowns: activeScoped, now })
        accountIntegrationMap.set(accountKey, integrationID)

        for (const [markerKey, marker] of activeCooldownMarkers.entries()) {
          if (marker.accountKey !== accountKey || marker.until > now) continue
          activeCooldownMarkers.delete(markerKey)
          yield* recordActivity({
            kind: "cooldown_cleared",
            timestamp: now,
            integrationID,
            accountKey,
            label: resolvedLabel,
            status,
            scopeType: marker.scopeType,
            scopeKey: marker.scopeKey,
            message: `Cooldown expired for ${resolvedLabel} (${marker.scopeKey})`,
          })
        }

        const info = AccountInfo.make({
          accountKey,
          integrationID,
          source: connection.type,
          credentialID: connection.type === "credential" ? connection.id : null,
          envVar: isEnv ? connection.name : null,
          label: resolvedLabel,
          methodID: storedCred?.value.type === "oauth" ? storedCred.value.methodID : null,
          authType: connection.type === "credential" ? connection.method : "env",
          enabled,
          priority,
          weight,
          maxConcurrency,
          inFlight,
          queued: status === "busy" ? queuedForIntegration : 0,
          activeSessions,
          status,
          cooldownUntil,
          ...(activeScoped.length > 0 ? { scopedCooldowns: activeScoped } : {}),
          ...(emailHint !== undefined ? { email: emailHint } : {}),
          safeToReset: resetPolicy.safeToReset,
          resetPolicyReason: resetPolicy.resetPolicyReason,
          lastErrorCode,
          lastErrorMessage,
          consecutiveFailures: row?.consecutive_failures ?? 0,
          totalRequests: row?.total_requests ?? 0,
          successfulRequests: row?.successful_requests ?? 0,
          failedRequests: row?.failed_requests ?? 0,
          rateLimitHits: row?.rate_limit_hits ?? 0,
          totalInputTokens: row?.total_input_tokens ?? 0,
          totalOutputTokens: row?.total_output_tokens ?? 0,
          lastUsedAt: Math.max(runtime?.lastUsedAt ?? 0, row?.last_used_at ?? 0) || null,
          rateLimitRemainingRequests: row?.rate_limit_remaining_requests ?? null,
          rateLimitRemainingTokens: row?.rate_limit_remaining_tokens ?? null,
          rateLimitResetAt: row?.rate_limit_reset_at ?? null,
        })

        views.push({
          index,
          info,
          connection,
          statusOverride,
          effectiveLastUsedAt: info.lastUsedAt ?? 0,
          requestStatus,
          requestCooldownUntil,
          requestErrorMessage,
          requestScope: matchedScoped,
        })
      }

      return views
    })

    const publishUpdate = (integrationID?: IntegrationSchema.ID, accountKey?: string) =>
      bus.publish(Event.Updated, {
        integrationID,
        accountKey,
      })

    const releaseRuntimeSlot = (integrationID: IntegrationSchema.ID, accountKey: string, sessionID?: string) => {
      const rt = accountRuntimes.get(accountKey)
      if (rt) {
        rt.inFlight = Math.max(0, rt.inFlight - 1)
        if (sessionID) {
          const prev = rt.sessions.get(sessionID) ?? 0
          if (prev <= 1) rt.sessions.delete(sessionID)
          else rt.sessions.set(sessionID, prev - 1)
        }
      }
      wakeWaiters(integrationID)
    }

    const scheduleExpiryCheck = (
      integrationID: IntegrationSchema.ID,
      accountKey: string,
      label: string,
      scopeType: CooldownScopeType,
      scopeKey: string,
      untilMs: number,
    ) => {
      const timerKey = `${accountKey}::${scopeKey}`
      activeCooldownMarkers.set(timerKey, {
        integrationID,
        accountKey,
        label,
        scopeType,
        scopeKey,
        until: untilMs,
      })
      const prev = expiryTimers.get(timerKey)
      if (prev) clearTimeout(prev)
      const delay = Math.max(50, untilMs - Date.now() + 25)
      if (delay > 2_147_483_647) return
      const timer = setTimeout(() => {
        expiryTimers.delete(timerKey)
        runLayerFork(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            yield* mutex.withPermit(
              Effect.gen(function* () {
                yield* getScopedMap(accountKey, now)
                if (!(yield* PublicMode.isEnabled())) {
                  const row = yield* db
                    .select()
                    .from(IntegrationPoolAccountTable)
                    .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
                    .get()
                    .pipe(Effect.orDie)
                  if (
                    row &&
                    row.cooldown_until !== null &&
                    row.cooldown_until <= now &&
                    row.status_override !== "auth_error"
                  ) {
                    yield* db
                      .update(IntegrationPoolAccountTable)
                      .set({
                        status_override: null,
                        cooldown_until: null,
                        last_error_code: null,
                        last_error_message: null,
                        time_updated: now,
                      })
                      .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
                      .run()
                      .pipe(Effect.orDie)
                  }
                }
              }),
            )
            const marker = activeCooldownMarkers.get(timerKey)
            if (marker && marker.until <= now) {
              activeCooldownMarkers.delete(timerKey)
              yield* recordActivity({
                kind: "cooldown_cleared",
                timestamp: now,
                integrationID,
                accountKey,
                label,
                status: "ready",
                scopeType,
                scopeKey,
                message: `Cooldown expired for ${label} (${scopeKey})`,
              })
            }
            wakeWaiters(integrationID)
            yield* publishUpdate(integrationID, accountKey)
          }).pipe(Effect.ignore),
        )
      }, delay)
      timer.unref()
      expiryTimers.set(timerKey, timer)
    }

    const createLease = (
      integrationID: IntegrationSchema.ID,
      connection: IntegrationConnection.Info,
      startedAt: number,
      sessionID?: string,
      modelID?: string,
    ): Lease => {
      const accountKey = connectionAccountKey(connection)
      const label = connectionLabel(connection)
      const leaseID = crypto.randomUUID()
      let settled = false

      const settle = (fn: () => Effect.Effect<void>) =>
        Effect.gen(function* () {
          if (settled) return
          settled = true
          yield* mutex.withPermit(
            Effect.sync(() => {
              releaseRuntimeSlot(integrationID, accountKey, sessionID)
            }),
          )
          yield* fn()
        })

      return {
        leaseID,
        integrationID,
        accountKey,
        ...(modelID === undefined ? {} : { modelID }),
        connection,
        ref: { leaseID, integrationID, accountKey, ...(modelID === undefined ? {} : { modelID }) },
        releaseSuccess: (usage) =>
          settle(() =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              const durationMs = Math.max(0, now - startedAt)
              const inputTokens = Math.max(0, Math.floor(usage?.inputTokens ?? 0))
              const outputTokens = Math.max(0, Math.floor(usage?.outputTokens ?? 0))
              let rateLimitRemainingRequests: number | null = null
              let rateLimitRemainingTokens: number | null = null
              yield* mutex.withPermit(
                Effect.gen(function* () {
                  if (modelID) {
                    yield* clearScopedCooldown(accountKey, modelScopeKey(modelID))
                    activeCooldownMarkers.delete(`${accountKey}::${modelScopeKey(modelID)}`)
                  }
                  const row = yield* upsertDefaults(integrationID, accountKey)
                  if (!row) return
                  rateLimitRemainingRequests = row.rate_limit_remaining_requests
                  rateLimitRemainingTokens = row.rate_limit_remaining_tokens
                  yield* db
                    .update(IntegrationPoolAccountTable)
                    .set({
                      status_override: null,
                      cooldown_until: null,
                      last_error_code: null,
                      last_error_message: null,
                      consecutive_failures: 0,
                      total_requests: row.total_requests + 1,
                      successful_requests: row.successful_requests + 1,
                      total_input_tokens: row.total_input_tokens + inputTokens,
                      total_output_tokens: row.total_output_tokens + outputTokens,
                      last_used_at: now,
                      time_updated: now,
                    })
                    .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
                    .run()
                    .pipe(Effect.orDie)
                }),
              )
              const activeInFlight = accountRuntimes.get(accountKey)?.inFlight ?? 0
              const poolInFlight = poolInFlightCount(integrationID)
              yield* Effect.logInfo("integration pool lease settled", {
                integrationID,
                modelID,
                account: maskAccountKey(accountKey),
                outcome: "success",
                status: "ready",
                durationMs,
                inputTokens,
                outputTokens,
                activeInFlight,
                cooldownRemainingMs: 0,
              })
              yield* recordActivity({
                kind: "request_succeeded",
                timestamp: now,
                integrationID,
                accountKey,
                label,
                modelID,
                status: "ready",
                outcome: "success",
                durationMs,
                inputTokens,
                outputTokens,
                activeInFlight,
                poolInFlight,
                rateLimitRemainingRequests,
                rateLimitRemainingTokens,
                message: `Completed request on ${label}${modelID ? ` (${modelID})` : ""} in ${durationMs}ms`,
              })
              yield* publishUpdate(integrationID, accountKey)
            }),
          ),
        releaseFailure: (failure) =>
          settle(() =>
            Effect.gen(function* () {
              if (failure.kind === "non_account") return
              const now = yield* Clock.currentTimeMillis
              const secrets = yield* secretsForConnection(connection)
              const cleanMessage = sanitizeMessage(failure.message, secrets)
              const effectiveModelID = failure.modelID ?? modelID
              const scope =
                failure.scopeType && failure.scopeKey
                  ? { scopeType: failure.scopeType, scopeKey: failure.scopeKey }
                  : extractFailureScope({ kind: failure.kind, message: cleanMessage, modelID: effectiveModelID })

              let loggedStatus: AccountStatus = "cooldown"
              let loggedCooldownRemainingMs = 0
              let scheduledUntil: number | undefined
              const durationMs = Math.max(0, now - startedAt)

              yield* mutex.withPermit(
                Effect.gen(function* () {
                  const row = yield* upsertDefaults(integrationID, accountKey)
                  if (!row) return
                  const prevExpired =
                    row.cooldown_until !== null && row.cooldown_until <= now && row.status_override !== "auth_error"
                  const nextFailures = (prevExpired ? 0 : row.consecutive_failures) + 1
                  let cooldownUntil: number | null = prevExpired ? null : row.cooldown_until
                  let statusOverride: string | null = prevExpired ? null : row.status_override
                  let rateLimitHits = row.rate_limit_hits
                  let delayMs: number | undefined

                  if (failure.kind === "rate_limit") {
                    rateLimitHits += 1
                    delayMs =
                      failure.retryAfterMs !== undefined
                        ? Math.max(10, failure.retryAfterMs)
                        : Math.min(300_000, 15_000 * 2 ** Math.min(nextFailures - 1, 4))
                  } else if (failure.kind === "quota") {
                    delayMs =
                      failure.retryAfterMs !== undefined ? Math.max(10, failure.retryAfterMs) : DEFAULT_QUOTA_COOLDOWN_MS
                  } else if (failure.kind === "auth") {
                    delayMs = undefined
                  } else if (failure.kind === "internal") {
                    delayMs =
                      failure.retryAfterMs !== undefined
                        ? Math.max(10, Math.min(30_000, failure.retryAfterMs))
                        : Math.min(15_000, 2_000 * 2 ** Math.min(nextFailures - 1, 3))
                  } else if (failure.kind === "transport") {
                    delayMs = Math.min(10_000, 1_500 * 2 ** Math.min(nextFailures - 1, 2))
                  }

                  if (scope.scopeType === "model" && delayMs !== undefined) {
                    const scopedUntil = now + delayMs
                    yield* setScopedCooldown(
                      accountKey,
                      CooldownScope.make({
                        scopeType: "model",
                        scopeKey: scope.scopeKey,
                        cooldownUntil: scopedUntil,
                        kind: failure.kind,
                        message: cleanMessage,
                      }),
                      now,
                    )
                    loggedStatus = statusFromErrorKind(failure.kind)
                    loggedCooldownRemainingMs = delayMs
                    scheduledUntil = scopedUntil
                  } else {
                    if (failure.kind === "rate_limit") {
                      cooldownUntil = now + (delayMs ?? 15_000)
                      statusOverride = null
                    } else if (failure.kind === "quota") {
                      statusOverride = "quota_exceeded"
                      cooldownUntil = now + (delayMs ?? DEFAULT_QUOTA_COOLDOWN_MS)
                    } else if (failure.kind === "auth") {
                      statusOverride = "auth_error"
                      cooldownUntil = null
                    } else {
                      cooldownUntil = now + (delayMs ?? 2_000)
                      statusOverride = null
                    }
                    if (scope.scopeType === "project" || scope.scopeType === "quota_pool") {
                      if (cooldownUntil !== null) {
                        yield* setScopedCooldown(
                          accountKey,
                          CooldownScope.make({
                            scopeType: scope.scopeType,
                            scopeKey: scope.scopeKey,
                            cooldownUntil,
                            kind: failure.kind,
                            message: cleanMessage,
                          }),
                          now,
                        )
                      }
                    }
                    loggedStatus = statusOverride === "auth_error" ? "auth_error" : statusFromErrorKind(failure.kind, statusOverride)
                    loggedCooldownRemainingMs = cooldownUntil !== null ? Math.max(0, cooldownUntil - now) : 0
                    scheduledUntil = cooldownUntil ?? undefined
                  }

                  yield* db
                    .update(IntegrationPoolAccountTable)
                    .set({
                      status_override: statusOverride,
                      cooldown_until: cooldownUntil,
                      last_error_code: failure.kind,
                      last_error_message: cleanMessage,
                      consecutive_failures: nextFailures,
                      total_requests: row.total_requests + 1,
                      failed_requests: row.failed_requests + 1,
                      rate_limit_hits: rateLimitHits,
                      last_used_at: now,
                      ...(failure.rateLimitRemainingRequests !== undefined
                        ? { rate_limit_remaining_requests: failure.rateLimitRemainingRequests }
                        : {}),
                      ...(failure.rateLimitRemainingTokens !== undefined
                        ? { rate_limit_remaining_tokens: failure.rateLimitRemainingTokens }
                        : {}),
                      ...(failure.rateLimitResetAt !== undefined
                        ? { rate_limit_reset_at: failure.rateLimitResetAt }
                        : {}),
                      time_updated: now,
                    })
                    .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
                    .run()
                    .pipe(Effect.orDie)
                }),
              )
              const activeInFlight = accountRuntimes.get(accountKey)?.inFlight ?? 0
              const poolInFlight = poolInFlightCount(integrationID)
              yield* Effect.logWarning("integration pool lease settled", {
                integrationID,
                modelID: effectiveModelID,
                account: maskAccountKey(accountKey),
                outcome: "failure",
                failureKind: failure.kind,
                status: loggedStatus,
                scopeType: scope.scopeType,
                scopeKey: scope.scopeKey,
                durationMs,
                activeInFlight,
                cooldownRemainingMs: loggedCooldownRemainingMs,
                reason: cleanMessage,
              })
              yield* recordActivity({
                kind: "request_failed",
                timestamp: now,
                integrationID,
                accountKey,
                label,
                modelID: effectiveModelID,
                status: loggedStatus,
                outcome: "failure",
                durationMs,
                activeInFlight,
                poolInFlight,
                retryAfterMs: loggedCooldownRemainingMs > 0 ? loggedCooldownRemainingMs : failure.retryAfterMs,
                cooldownUntil: scheduledUntil,
                scopeType: scope.scopeType,
                scopeKey: scope.scopeKey,
                errorKind: failure.kind,
                rateLimitRemainingRequests: failure.rateLimitRemainingRequests,
                rateLimitRemainingTokens: failure.rateLimitRemainingTokens,
                reason: cleanMessage,
                message: `Request failed on ${label} (${failure.kind}): ${cleanMessage}`,
              })
              if (failure.kind === "rate_limit" || failure.kind === "quota") {
                yield* recordActivity({
                  kind: "rate_limit",
                  timestamp: now,
                  integrationID,
                  accountKey,
                  label,
                  modelID: effectiveModelID,
                  status: loggedStatus,
                  retryAfterMs: loggedCooldownRemainingMs > 0 ? loggedCooldownRemainingMs : failure.retryAfterMs,
                  cooldownUntil: scheduledUntil,
                  scopeType: scope.scopeType,
                  scopeKey: scope.scopeKey,
                  rateLimitRemainingRequests: failure.rateLimitRemainingRequests,
                  rateLimitRemainingTokens: failure.rateLimitRemainingTokens,
                  reason: cleanMessage,
                  message: `${failure.kind === "quota" ? "Quota" : "Rate limit"} hit on ${label} (${scope.scopeKey})`,
                })
              }
              if (scheduledUntil !== undefined && scheduledUntil > now) {
                scheduleExpiryCheck(integrationID, accountKey, label, scope.scopeType, scope.scopeKey, scheduledUntil)
                yield* recordActivity({
                  kind: "cooldown_started",
                  timestamp: now,
                  integrationID,
                  accountKey,
                  label,
                  modelID: effectiveModelID,
                  status: loggedStatus,
                  retryAfterMs: scheduledUntil - now,
                  cooldownUntil: scheduledUntil,
                  scopeType: scope.scopeType,
                  scopeKey: scope.scopeKey,
                  errorKind: failure.kind,
                  reason: cleanMessage,
                  message: `Cooldown active for ${label} (${scope.scopeKey}, ${formatWaitDuration(scheduledUntil - now)})`,
                })
              }
              wakeWaiters(integrationID)
              yield* publishUpdate(integrationID, accountKey)
            }),
          ),
        releaseNeutral: () => settle(() => Effect.void),
      }
    }

    const summarizeUnavailable = (views: ReadonlyArray<CandidateView>, excluded: ReadonlySet<string> | undefined, now: number) =>
      views
        .filter((v) => v.requestStatus !== "ready" || Boolean(excluded?.has(v.info.accountKey)))
        .map((v) => ({
          account: maskAccountKey(v.info.accountKey),
          label: v.info.label,
          status: excluded?.has(v.info.accountKey) ? "excluded_in_cycle" : v.requestStatus,
          activeInFlight: v.info.inFlight,
          cooldownRemainingMs: v.requestCooldownUntil !== null ? Math.max(0, v.requestCooldownUntil - now) : 0,
          scope: v.requestScope?.scopeKey ?? (v.requestCooldownUntil ? "account" : undefined),
          reason:
            excluded?.has(v.info.accountKey)
              ? "already_failed_this_turn"
              : (v.requestErrorMessage ?? (!v.info.enabled ? "disabled" : v.requestStatus)),
        }))

    const acquireFromConnections = (input: {
      readonly integrationID: IntegrationSchema.ID
      readonly connections: ReadonlyArray<IntegrationConnection.Info>
      readonly loadConnections?: () => Effect.Effect<ReadonlyArray<IntegrationConnection.Info>>
      readonly sessionID?: string
      readonly modelID?: string
      readonly excludedAccountKeys?: ReadonlySet<string>
      readonly waitTimeoutMs?: number
    }): Effect.Effect<Option.Option<Lease>, PoolExhaustedError> =>
      Effect.gen(function* () {
        const waitTimeoutMs = input.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
        const startedAt = yield* Clock.currentTimeMillis
        const deadline = startedAt + Math.max(0, waitTimeoutMs)
        let currentConnections = input.connections

        while (true) {
          if (currentConnections.length === 0) return Option.none()

          const strategy = yield* getStrategy(input.integrationID)
          const now = yield* Clock.currentTimeMillis

          type PickStep =
            | {
                readonly _tag: "Picked"
                readonly lease: Lease
                readonly label: string
                readonly activeInFlight: number
                readonly poolInFlight: number
                readonly now: number
                readonly skipped: ReturnType<typeof summarizeUnavailable>
              }
            | {
                readonly _tag: "Wait"
                readonly waiter: Deferred.Deferred<void>
                readonly runtime: IntegrationRuntime
                readonly busySummary: ReturnType<typeof summarizeUnavailable>
              }
            | {
                readonly _tag: "Exhausted"
                readonly error: PoolExhaustedError
                readonly accountsSummary: ReturnType<typeof summarizeUnavailable>
              }

          const outcome: PickStep = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const pick: PickStep = yield* mutex.withPermit(
                Effect.gen(function* () {
                  const views = yield* buildAccountViews(input.integrationID, currentConnections, now, input.modelID)
                  const ir = getIntegrationRuntime(input.integrationID)
                  const excluded = input.excludedAccountKeys

                  const enabledViews = views.filter((v) => v.info.enabled && v.info.status !== "unavailable")
                  const eligible = views.filter(
                    (v) => v.requestStatus === "ready" && (!excluded || !excluded.has(v.info.accountKey)),
                  )
                  let winner = selectCandidate(eligible, strategy, ir.cursor, views.length, now)

                  // When only one enabled account exists in the pool, keep forwarding fresh requests
                  // directly (unless excluded within the current failover cycle, at maxConcurrency, or auth_error)
                  // so a transient failure or model-specific quota does not lock out the entire integration.
                  if (
                    !winner &&
                    enabledViews.length === 1 &&
                    enabledViews[0]!.requestStatus !== "busy" &&
                    enabledViews[0]!.requestStatus !== "auth_error" &&
                    (!excluded || !excluded.has(enabledViews[0]!.info.accountKey))
                  ) {
                    winner = enabledViews[0]
                  }

                  if (winner) {
                    ir.cursor = (winner.index + 1) % Math.max(1, views.length)
                    const ar = getAccountRuntime(winner.info.accountKey)
                    ar.inFlight += 1
                    ar.lastUsedAt = now
                    if (input.sessionID) {
                      ar.sessions.set(input.sessionID, (ar.sessions.get(input.sessionID) ?? 0) + 1)
                    }
                    const skipped = summarizeUnavailable(views, excluded, now).filter(
                      (item) => item.account !== maskAccountKey(winner!.info.accountKey),
                    )
                    return {
                      _tag: "Picked" as const,
                      lease: createLease(input.integrationID, winner.connection, now, input.sessionID, input.modelID),
                      label: winner.info.label,
                      activeInFlight: ar.inFlight,
                      poolInFlight: poolInFlightCount(input.integrationID),
                      now,
                      skipped,
                    }
                  }

                  const busyUnexcluded = views.filter(
                    (v) => v.requestStatus === "busy" && (!excluded || !excluded.has(v.info.accountKey)),
                  )
                  if (busyUnexcluded.length > 0 && now < deadline) {
                    const waiter = yield* Deferred.make<void>()
                    ir.queued += 1
                    ir.waiters.add(waiter)
                    return {
                      _tag: "Wait" as const,
                      waiter,
                      runtime: ir,
                      busySummary: summarizeUnavailable(views, excluded, now),
                    }
                  }

                  if (busyUnexcluded.length > 0) {
                    return {
                      _tag: "Exhausted" as const,
                      accountsSummary: summarizeUnavailable(views, excluded, now),
                      error: new PoolExhaustedError({
                        integrationID: input.integrationID,
                        strategy,
                        reason: "busy",
                        message: `All enabled accounts for ${input.integrationID} are currently at max concurrency.`,
                      }),
                    }
                  }

                  const cooldownCandidates = views.filter(
                    (v) =>
                      v.info.enabled &&
                      v.requestCooldownUntil !== null &&
                      v.requestCooldownUntil > now &&
                      v.requestStatus !== "auth_error",
                  )
                  const nextCooldownUntil =
                    cooldownCandidates.length > 0
                      ? Math.min(...cooldownCandidates.map((c) => c.requestCooldownUntil!))
                      : undefined
                  const retryAfterMs =
                    nextCooldownUntil !== undefined ? Math.max(0, nextCooldownUntil - now) : undefined

                  const allDisabled = views.every((v) => !v.info.enabled)
                  const reason = allDisabled
                    ? ("all_disabled" as const)
                    : cooldownCandidates.length > 0
                      ? ("cooldown" as const)
                      : ("all_failed" as const)

                  const latestFailure = enabledViews
                    .filter((v) => Boolean(v.requestErrorMessage))
                    .toSorted((a, b) => (b.effectiveLastUsedAt ?? 0) - (a.effectiveLastUsedAt ?? 0))[0]
                    ?.requestErrorMessage
                  const errDetail = latestFailure ? ` Last error: ${latestFailure}` : ""
                  const retryDetail = retryAfterMs !== undefined ? ` (retry in ${formatWaitDuration(retryAfterMs)})` : ""
                  const allModelScoped =
                    input.modelID !== undefined &&
                    cooldownCandidates.length > 0 &&
                    cooldownCandidates.every((c) => c.requestScope?.scopeType === "model")
                  const scopeNote = allModelScoped ? ` (model ${input.modelID})` : ""

                  return {
                    _tag: "Exhausted" as const,
                    accountsSummary: summarizeUnavailable(views, excluded, now),
                    error: new PoolExhaustedError({
                      integrationID: input.integrationID,
                      strategy,
                      reason,
                      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                      message:
                        reason === "all_disabled"
                          ? `All accounts in the ${input.integrationID} pool are disabled.`
                          : reason === "cooldown"
                            ? `All available accounts for ${input.integrationID}${scopeNote} are cooling down${retryDetail}.${errDetail} Run \`sanscode pool reset ${input.integrationID}\` or connect another account.`
                            : `No healthy accounts remain in the ${input.integrationID} pool.${errDetail} Run \`sanscode integration connect ${input.integrationID}\` or \`sanscode pool reset ${input.integrationID}\`.`,
                    }),
                  }
                }),
              )

              if (pick._tag !== "Wait") return pick
              const remainingMs = Math.max(1, deadline - (yield* Clock.currentTimeMillis))
              yield* Effect.logInfo("integration pool waiting for slot", {
                integrationID: input.integrationID,
                modelID: input.modelID,
                remainingMs,
                accounts: pick.busySummary,
              })
              yield* restore(Deferred.await(pick.waiter)).pipe(
                Effect.timeoutOption(Duration.millis(remainingMs)),
                Effect.ensuring(
                  Effect.sync(() => {
                    pick.runtime.queued = Math.max(0, pick.runtime.queued - 1)
                    pick.runtime.waiters.delete(pick.waiter)
                  }),
                ),
              )
              return pick
            }),
          )

          if (outcome._tag === "Picked") {
            const masked = maskAccountKey(outcome.lease.accountKey)
            const prev = lastSelectedAccount.get(input.integrationID)
            lastSelectedAccount.set(input.integrationID, {
              accountKey: outcome.lease.accountKey,
              maskedAccountID: masked,
              label: outcome.label,
            })
            yield* Effect.logInfo("integration pool lease acquired", {
              integrationID: input.integrationID,
              modelID: input.modelID,
              strategy,
              selectedAccount: masked,
              label: outcome.label,
              status: "ready",
              activeInFlight: outcome.activeInFlight,
              poolInFlight: outcome.poolInFlight,
              cooldownRemainingMs: 0,
              skippedCount: outcome.skipped.length,
              ...(outcome.skipped.length > 0 ? { skipped: outcome.skipped } : {}),
            })
            if (prev && prev.accountKey !== outcome.lease.accountKey) {
              yield* recordActivity({
                kind: "rotation",
                timestamp: outcome.now,
                integrationID: input.integrationID,
                accountKey: outcome.lease.accountKey,
                label: outcome.label,
                modelID: input.modelID,
                strategy,
                fromAccount: prev.maskedAccountID,
                toAccount: masked,
                activeInFlight: outcome.activeInFlight,
                poolInFlight: outcome.poolInFlight,
                message: `Rotated from ${prev.label} (${prev.maskedAccountID}) to ${outcome.label} (${masked})`,
              })
            }
            yield* recordActivity({
              kind: "request_acquired",
              timestamp: outcome.now,
              integrationID: input.integrationID,
              accountKey: outcome.lease.accountKey,
              label: outcome.label,
              modelID: input.modelID,
              status: "ready",
              strategy,
              activeInFlight: outcome.activeInFlight,
              poolInFlight: outcome.poolInFlight,
              message: `Acquired slot on ${outcome.label}${input.modelID ? ` for ${input.modelID}` : ""} (inFlight=${outcome.activeInFlight}, poolInFlight=${outcome.poolInFlight})`,
            })
            yield* publishUpdate(input.integrationID, outcome.lease.accountKey)
            return Option.some(outcome.lease)
          }
          if (outcome._tag === "Exhausted") {
            yield* Effect.logWarning("integration pool exhausted", {
              integrationID: input.integrationID,
              modelID: input.modelID,
              strategy,
              reason: outcome.error.reason,
              retryAfterMs: outcome.error.retryAfterMs,
              accounts: outcome.accountsSummary,
            })
            return yield* outcome.error
          }
          if (input.loadConnections) {
            currentConnections = yield* input.loadConnections()
          }
        }
      })

    const recordRateLimitHeaders = Effect.fn("IntegrationPoolState.recordRateLimitHeaders")(function* (
      integrationID: IntegrationSchema.ID,
      accountKey: string,
      headersInput: unknown,
    ) {
      const now = yield* Clock.currentTimeMillis
      const info = extractRateLimitInfo(headersInput, now)
      if (!info) return
      yield* mutex.withPermit(
        Effect.gen(function* () {
          const row = yield* upsertDefaults(integrationID, accountKey)
          if (!row) return
          yield* db
            .update(IntegrationPoolAccountTable)
            .set({
              ...(info.remainingRequests !== undefined
                ? { rate_limit_remaining_requests: info.remainingRequests }
                : {}),
              ...(info.remainingTokens !== undefined
                ? { rate_limit_remaining_tokens: info.remainingTokens }
                : {}),
              ...(info.resetAt !== undefined ? { rate_limit_reset_at: info.resetAt } : {}),
              time_updated: now,
            })
            .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
            .run()
            .pipe(Effect.orDie)
        }),
      )
    })

    const rateLimitMiddleware: RequestExecutor.HttpMiddleware = (request, handler) =>
      Effect.gen(function* () {
        const leased = yield* CurrentLease
        const response = yield* handler(request)
        if (leased) {
          yield* recordRateLimitHeaders(leased.integrationID, leased.accountKey, response.headers).pipe(Effect.ignore)
        }
        return response
      })

    const withMiddleware = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      RequestExecutor.withMiddleware(rateLimitMiddleware)(effect)

    const hasHealthyAlternativeForConnections = Effect.fn("IntegrationPoolState.hasHealthyAlternative")(function* (
      integrationID: IntegrationSchema.ID,
      connections: ReadonlyArray<IntegrationConnection.Info>,
      excludedAccountKeys: ReadonlySet<string>,
      modelID?: string,
    ) {
      if (connections.length === 0) return { available: false }
      const now = yield* Clock.currentTimeMillis
      const views = yield* buildAccountViews(integrationID, connections, now, modelID)
      const available = views.some(
        (v) =>
          (v.requestStatus === "ready" || v.requestStatus === "busy") && !excludedAccountKeys.has(v.info.accountKey),
      )
      if (available) return { available: true }
      const cooldowns = views
        .filter(
          (v) =>
            v.info.enabled &&
            v.requestStatus !== "auth_error" &&
            v.requestCooldownUntil !== null &&
            v.requestCooldownUntil > now,
        )
        .map((v) => Math.max(0, v.requestCooldownUntil! - now))
      return {
        available: false,
        nextCooldownMs: cooldowns.length > 0 ? Math.min(...cooldowns) : undefined,
      }
    })

    const peekPreferredFromConnections = Effect.fn("IntegrationPoolState.peekPreferred")(function* (
      integrationID: IntegrationSchema.ID,
      connections: ReadonlyArray<IntegrationConnection.Info>,
      modelID?: string,
    ) {
      if (connections.length === 0) return undefined
      const strategy = yield* getStrategy(integrationID)
      const now = yield* Clock.currentTimeMillis
      const views = yield* buildAccountViews(integrationID, connections, now, modelID)
      const ready = views.filter((v) => v.requestStatus === "ready")
      if (ready.length > 0) {
        const cursor = integrationRuntimes.get(integrationID)?.cursor ?? 0
        return selectCandidate(ready, strategy, cursor, views.length, now)?.connection
      }
      const busy = views.filter((v) => v.requestStatus === "busy")
      if (busy.length > 0) return busy[0]?.connection
      return connections[0]
    })

    const summaryForIntegration = Effect.fn("IntegrationPoolState.summaryForIntegration")(function* (
      integration: IntegrationSnapshot,
    ) {
      const now = yield* Clock.currentTimeMillis
      const strategy = yield* getStrategy(integration.id)
      const views = yield* buildAccountViews(integration.id, integration.connections, now)
      const accounts = views.map((v) => v.info)
      const ir = integrationRuntimes.get(integration.id)

      return IntegrationSummary.make({
        integrationID: integration.id,
        name: integration.name,
        strategy,
        totalAccounts: accounts.length,
        enabledAccounts: accounts.filter((a) => a.enabled).length,
        availableAccounts: accounts.filter((a) => a.status === "ready").length,
        busyAccounts: accounts.filter((a) => a.status === "busy").length,
        cooldownAccounts: accounts.filter((a) => a.status === "cooldown" || a.status === "rate_limited").length,
        errorAccounts: accounts.filter((a) => a.status === "auth_error" || a.status === "quota_exceeded").length,
        inFlightRequests: accounts.reduce((acc, a) => acc + a.inFlight, 0),
        queuedRequests: ir?.queued ?? 0,
        totalRequests: accounts.reduce((acc, a) => acc + a.totalRequests, 0),
        successfulRequests: accounts.reduce((acc, a) => acc + a.successfulRequests, 0),
        failedRequests: accounts.reduce((acc, a) => acc + a.failedRequests, 0),
        rateLimitHits: accounts.reduce((acc, a) => acc + a.rateLimitHits, 0),
        accounts,
      })
    })

    const overviewFromIntegrations = Effect.fn("IntegrationPoolState.overview")(function* (
      list: ReadonlyArray<IntegrationSnapshot>,
    ) {
      if (yield* PublicMode.isEnabled()) {
        return Overview.make({
          defaultStrategy: DEFAULT_STRATEGY,
          totalIntegrations: 0,
          totalAccounts: 0,
          availableAccounts: 0,
          inFlightRequests: 0,
          queuedRequests: 0,
          pools: [],
        })
      }
      const defaultStrategy = yield* readDefaultStrategy()
      const summaries: IntegrationSummary[] = []

      for (const info of list) {
        if (info.connections.length === 0) continue
        summaries.push(yield* summaryForIntegration(info))
      }

      summaries.sort((a, b) => a.name.localeCompare(b.name))

      return Overview.make({
        defaultStrategy,
        totalIntegrations: summaries.length,
        totalAccounts: summaries.reduce((acc, p) => acc + p.totalAccounts, 0),
        availableAccounts: summaries.reduce((acc, p) => acc + p.availableAccounts, 0),
        inFlightRequests: summaries.reduce((acc, p) => acc + p.inFlightRequests, 0),
        queuedRequests: summaries.reduce((acc, p) => acc + p.queuedRequests, 0),
        pools: summaries,
      })
    })

    const updateAccountFromConnections = Effect.fn("IntegrationPoolState.updateAccount")(function* (
      integration: IntegrationSnapshot,
      accountKey: string,
      patch: AccountPatch,
    ) {
      if (yield* PublicMode.isEnabled()) return undefined
      const matched = integration.connections.find((c) => connectionAccountKey(c) === accountKey)
      if (!matched) return undefined

      const now = yield* Clock.currentTimeMillis
      yield* mutex.withPermit(
        Effect.gen(function* () {
          const existing = yield* upsertDefaults(integration.id, accountKey)
          if (!existing) return
          yield* db
            .update(IntegrationPoolAccountTable)
            .set({
              enabled: patch.enabled ?? existing.enabled,
              priority: patch.priority ?? existing.priority,
              weight: patch.weight !== undefined ? Math.max(1, patch.weight) : existing.weight,
              max_concurrency: patch.maxConcurrency !== undefined ? patch.maxConcurrency : existing.max_concurrency,
              status_override: patch.resetHealth ? null : existing.status_override,
              cooldown_until: patch.resetHealth ? null : existing.cooldown_until,
              last_error_code: patch.resetHealth ? null : existing.last_error_code,
              last_error_message: patch.resetHealth ? null : existing.last_error_message,
              consecutive_failures: patch.resetHealth ? 0 : existing.consecutive_failures,
              time_updated: now,
            })
            .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
            .run()
            .pipe(Effect.orDie)
        }),
      )

      wakeWaiters(integration.id)
      const summary = yield* summaryForIntegration(integration)
      const updatedInfo = summary.accounts.find((a) => a.accountKey === accountKey)
      yield* recordActivity({
        kind: "account_updated",
        timestamp: now,
        integrationID: integration.id,
        accountKey,
        label: updatedInfo?.label,
        status: updatedInfo?.status,
        message: `Updated account ${updatedInfo?.label ?? maskAccountKey(accountKey)}: enabled=${updatedInfo?.enabled ?? true}, priority=${updatedInfo?.priority ?? 0}, weight=${updatedInfo?.weight ?? 1}`,
      })
      yield* publishUpdate(integration.id, accountKey)
      return updatedInfo
    })

    const clearAccountCooldownMarkers = (targetKeys?: ReadonlySet<string>, integrationID?: IntegrationSchema.ID) => {
      for (const [markerKey, marker] of activeCooldownMarkers.entries()) {
        if (targetKeys ? targetKeys.has(marker.accountKey) : !integrationID || marker.integrationID === integrationID) {
          activeCooldownMarkers.delete(markerKey)
          const timer = expiryTimers.get(markerKey)
          if (timer) {
            clearTimeout(timer)
            expiryTimers.delete(markerKey)
          }
        }
      }
    }

    const reset = Effect.fn("IntegrationPoolState.reset")(function* (input?: {
      readonly integrationID?: IntegrationSchema.ID
      readonly accountKey?: string
    }) {
      if (yield* PublicMode.isEnabled()) return
      const now = yield* Clock.currentTimeMillis
      const clearedKeys = new Set<string>()
      yield* mutex.withPermit(
        Effect.gen(function* () {
          const conditions = []
          if (input?.integrationID) conditions.push(eq(IntegrationPoolAccountTable.integration_id, input.integrationID))
          if (input?.accountKey) conditions.push(eq(IntegrationPoolAccountTable.account_key, input.accountKey))
          const matchingRows = yield* db
            .select({ accountKey: IntegrationPoolAccountTable.account_key })
            .from(IntegrationPoolAccountTable)
            .where(conditions.length > 0 ? and(...conditions) : undefined)
            .all()
            .pipe(Effect.orDie)
          yield* db
            .update(IntegrationPoolAccountTable)
            .set({
              status_override: null,
              cooldown_until: null,
              last_error_code: null,
              last_error_message: null,
              consecutive_failures: 0,
              rate_limit_remaining_requests: null,
              rate_limit_remaining_tokens: null,
              rate_limit_reset_at: null,
              time_updated: now,
            })
            .where(conditions.length > 0 ? and(...conditions) : undefined)
            .run()
            .pipe(Effect.orDie)
          for (const row of matchingRows) clearedKeys.add(row.accountKey)
          if (input?.accountKey) clearedKeys.add(input.accountKey)
          if (!input?.accountKey && !input?.integrationID) {
            for (const cachedKey of scopedCooldownsCache.keys()) clearedKeys.add(cachedKey)
          } else if (input?.integrationID) {
            const creds = yield* credentials.list(input.integrationID)
            for (const cred of creds) clearedKeys.add(`credential:${cred.id}`)
          }
          for (const key of clearedKeys) {
            yield* clearScopedCooldown(key)
          }
          clearAccountCooldownMarkers(clearedKeys.size > 0 ? clearedKeys : undefined, input?.integrationID)
        }),
      )

      yield* Effect.logInfo("integration pool state reset", {
        integrationID: input?.integrationID,
        ...(input?.accountKey ? { account: maskAccountKey(input.accountKey) } : {}),
      })
      yield* recordActivity({
        kind: "state_reset",
        timestamp: now,
        integrationID: input?.integrationID,
        accountKey: input?.accountKey,
        message: input?.accountKey
          ? `Reset pool state for ${maskAccountKey(input.accountKey)}`
          : input?.integrationID
            ? `Reset pool state for ${input.integrationID}`
            : "Reset pool state across all integrations",
      })
      if (input?.integrationID) {
        wakeWaiters(input.integrationID)
      } else {
        for (const id of integrationRuntimes.keys()) wakeWaiters(id)
      }
      yield* publishUpdate(input?.integrationID, input?.accountKey)
    })

    const resetSafe = Effect.fn("IntegrationPoolState.resetSafe")(function* (
      integrations: ReadonlyArray<IntegrationSnapshot>,
      input?: {
        readonly integrationID?: IntegrationSchema.ID
        readonly accountKey?: string
      },
    ) {
      if (yield* PublicMode.isEnabled()) {
        return { cleared: [], blocked: [] }
      }
      const now = yield* Clock.currentTimeMillis
      const cleared: string[] = []
      const blocked: Array<{ readonly accountKey: string; readonly label: string; readonly reason: string }> = []
      const filtered = input?.integrationID ? integrations.filter((i) => i.id === input.integrationID) : integrations
      for (const item of filtered) {
        const views = yield* buildAccountViews(item.id, item.connections, now)
        const targets = input?.accountKey ? views.filter((v) => v.info.accountKey === input.accountKey) : views
        for (const view of targets) {
          if (view.info.safeToReset === false) {
            blocked.push({
              accountKey: view.info.accountKey,
              label: view.info.label,
              reason: view.info.resetPolicyReason ?? "Reset blocked by active provider cooldown policy.",
            })
            continue
          }
          yield* reset({ integrationID: item.id, accountKey: view.info.accountKey })
          cleared.push(view.info.accountKey)
        }
      }
      return { cleared, blocked }
    })

    const listActivity = Effect.fn("IntegrationPoolState.listActivity")(function* (filter?: {
      readonly integrationID?: IntegrationSchema.ID
      readonly accountKey?: string
      readonly limit?: number
      readonly since?: number
    }) {
      const limit = Math.max(1, Math.min(1_000, filter?.limit ?? 250))
      const matched = activityBuffer.filter((entry) => {
        if (filter?.integrationID && entry.integrationID !== filter.integrationID) return false
        if (filter?.accountKey && entry.accountKey !== filter.accountKey) return false
        if (filter?.since !== undefined && entry.timestamp < filter.since) return false
        return true
      })
      return matched.slice(-limit)
    })

    const recordRetry = Effect.fn("IntegrationPoolState.recordRetry")(function* (input: {
      readonly integrationID: IntegrationSchema.ID
      readonly fromAccountKey: string
      readonly label?: string
      readonly modelID?: string
      readonly attempt: number
      readonly reason: string
      readonly retryAfterMs?: number
    }) {
      yield* recordActivity({
        kind: "retry",
        integrationID: input.integrationID,
        accountKey: input.fromAccountKey,
        label: input.label,
        modelID: input.modelID,
        fromAccount: maskAccountKey(input.fromAccountKey),
        attempt: input.attempt,
        retryAfterMs: input.retryAfterMs,
        reason: input.reason,
        message: `Retry/failover attempt #${input.attempt} after failure on ${maskAccountKey(input.fromAccountKey)}${input.modelID ? ` (${input.modelID})` : ""}`,
      })
    })

    const setStrategy = Effect.fn("IntegrationPoolState.setStrategy")(function* (input: {
      readonly integrationID?: IntegrationSchema.ID
      readonly strategy: Strategy
    }) {
      if (yield* PublicMode.isEnabled()) return
      const key = input.integrationID ? kvStrategyKey(input.integrationID) : KV_DEFAULT_STRATEGY
      strategyCache.set(key, input.strategy)
      yield* kv.set(key, input.strategy)
      yield* recordActivity({
        kind: "strategy_changed",
        integrationID: input.integrationID,
        strategy: input.strategy,
        message: input.integrationID
          ? `Changed strategy for ${input.integrationID} to ${input.strategy}`
          : `Changed global default strategy to ${input.strategy}`,
      })
      yield* publishUpdate(input.integrationID)
    })

    const removeAccountState = Effect.fn("IntegrationPoolState.removeAccountState")(function* (accountKey: string) {
      if (yield* PublicMode.isEnabled()) return
      let integrationID: IntegrationSchema.ID | undefined
      yield* mutex.withPermit(
        Effect.gen(function* () {
          const existing = yield* db
            .select({ integrationID: IntegrationPoolAccountTable.integration_id })
            .from(IntegrationPoolAccountTable)
            .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
            .get()
            .pipe(Effect.orDie)
          integrationID = existing?.integrationID
          yield* db
            .delete(IntegrationPoolAccountTable)
            .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
            .run()
            .pipe(Effect.orDie)
          yield* clearScopedCooldown(accountKey)
          accountRuntimes.delete(accountKey)
        }),
      )
      if (integrationID) wakeWaiters(integrationID)
      yield* publishUpdate(integrationID, accountKey)
    })

    // Sync pool state automatically when credentials are created, refreshed, updated, or deleted.
    const handleCredentialChange = Effect.fnUntraced(function* (input: {
      readonly integrationID: IntegrationSchema.ID
      readonly credentialID: CredentialSchema.ID
      readonly kind?: "updated" | "removed"
    }) {
      if (yield* PublicMode.isEnabled()) return
      const accountKey = `credential:${input.credentialID}`
      const removed =
        input.kind === "removed" || (yield* credentials.get(input.credentialID)) === undefined
      if (removed) {
        yield* db
          .delete(IntegrationPoolAccountTable)
          .where(eq(IntegrationPoolAccountTable.account_key, accountKey))
          .run()
          .pipe(Effect.orDie)
        yield* clearScopedCooldown(accountKey)
        accountRuntimes.delete(accountKey)
        wakeWaiters(input.integrationID)
        yield* publishUpdate(input.integrationID, accountKey)
        return
      }
      const now = yield* Clock.currentTimeMillis
      yield* clearScopedCooldown(accountKey)
      yield* db
        .update(IntegrationPoolAccountTable)
        .set({
          status_override: null,
          cooldown_until: null,
          last_error_code: null,
          last_error_message: null,
          consecutive_failures: 0,
          time_updated: now,
        })
        .where(
          and(
            eq(IntegrationPoolAccountTable.account_key, accountKey),
            inArray(IntegrationPoolAccountTable.status_override, ["auth_error"]),
          ),
        )
        .run()
        .pipe(Effect.orDie)
      wakeWaiters(input.integrationID)
      yield* publishUpdate(input.integrationID, accountKey)
    })

    const unsubCredentialNotify = yield* Effect.sync(() =>
      CredentialNotify.subscribe((change) => handleCredentialChange(change)),
    )
    yield* Effect.addFinalizer(() => unsubCredentialNotify)

    const unsubBus = yield* bus.listen((event) => {
      if (event.type !== Credential.Event.Updated.type) return Effect.void
      const data = event.data as { readonly integrationID?: IntegrationSchema.ID; readonly credentialID?: string }
      if (!data.integrationID || !data.credentialID) return Effect.void
      return handleCredentialChange({
        integrationID: data.integrationID,
        credentialID: data.credentialID as CredentialSchema.ID,
      })
    })
    yield* Effect.addFinalizer(() => unsubBus)

    return Service.of({
      acquireFromConnections,
      withMiddleware,
      rateLimitMiddleware,
      overviewFromIntegrations,
      summaryForIntegration,
      updateAccountFromConnections,
      reset,
      resetSafe,
      listActivity,
      recordRetry,
      setStrategy,
      getStrategy,
      removeAccountState,
      recordRateLimitHeaders,
      hasHealthyAlternativeForConnections,
      peekPreferredFromConnections,
      secretsForConnection,
      classifyError,
      sanitizeMessage,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Credential.node, KV.node, Bus.node, PublicMode.node],
})
