export * as IntegrationPool from "./integration-pool.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { Credential } from "./credential.js"
import { IntegrationID } from "./integration-id.js"
import { optional } from "./schema.js"

export const Strategy = Schema.Literals(["least_loaded", "round_robin", "priority"]).annotate({
  identifier: "IntegrationPool.Strategy",
})
export type Strategy = typeof Strategy.Type

export const AccountStatus = Schema.Literals([
  "ready",
  "busy",
  "cooldown",
  "rate_limited",
  "quota_exceeded",
  "auth_error",
  "disabled",
  "unavailable",
]).annotate({
  identifier: "IntegrationPool.AccountStatus",
})
export type AccountStatus = typeof AccountStatus.Type

export const AccountSource = Schema.Literals(["credential", "env"]).annotate({
  identifier: "IntegrationPool.AccountSource",
})
export type AccountSource = typeof AccountSource.Type

export const AuthType = Schema.Literals(["oauth", "key", "external", "env"]).annotate({
  identifier: "IntegrationPool.AuthType",
})
export type AuthType = typeof AuthType.Type

export const CooldownScopeType = Schema.Literals(["account", "model", "project", "quota_pool"]).annotate({
  identifier: "IntegrationPool.CooldownScopeType",
})
export type CooldownScopeType = typeof CooldownScopeType.Type

export const CooldownScope = Schema.Struct({
  scopeType: CooldownScopeType,
  scopeKey: Schema.String,
  cooldownUntil: Schema.Number,
  kind: Schema.String,
  message: Schema.NullOr(Schema.String),
}).annotate({ identifier: "IntegrationPool.CooldownScope" })
export type CooldownScope = typeof CooldownScope.Type

export const AccountInfo = Schema.Struct({
  accountKey: Schema.String,
  integrationID: IntegrationID,
  source: AccountSource,
  credentialID: Schema.NullOr(Credential.ID),
  envVar: Schema.NullOr(Schema.String),
  label: Schema.String,
  methodID: Schema.NullOr(Schema.String),
  authType: Schema.NullOr(AuthType),
  enabled: Schema.Boolean,
  priority: Schema.Int,
  weight: Schema.Int,
  maxConcurrency: Schema.NullOr(Schema.Int),
  inFlight: Schema.Int,
  queued: Schema.Int,
  activeSessions: Schema.Int,
  status: AccountStatus,
  cooldownUntil: Schema.NullOr(Schema.Number),
  scopedCooldowns: Schema.optionalKey(Schema.Array(CooldownScope)),
  email: Schema.optionalKey(Schema.String),
  safeToReset: Schema.optionalKey(Schema.Boolean),
  resetPolicyReason: Schema.optionalKey(Schema.String),
  lastErrorCode: Schema.NullOr(Schema.String),
  lastErrorMessage: Schema.NullOr(Schema.String),
  consecutiveFailures: Schema.Int,
  totalRequests: Schema.Int,
  successfulRequests: Schema.Int,
  failedRequests: Schema.Int,
  rateLimitHits: Schema.Int,
  totalInputTokens: Schema.Number,
  totalOutputTokens: Schema.Number,
  lastUsedAt: Schema.NullOr(Schema.Number),
  rateLimitRemainingRequests: Schema.NullOr(Schema.Number),
  rateLimitRemainingTokens: Schema.NullOr(Schema.Number),
  rateLimitResetAt: Schema.NullOr(Schema.Number),
}).annotate({ identifier: "IntegrationPool.AccountInfo" })
export type AccountInfo = typeof AccountInfo.Type

export const IntegrationSummary = Schema.Struct({
  integrationID: IntegrationID,
  name: Schema.String,
  strategy: Strategy,
  totalAccounts: Schema.Int,
  enabledAccounts: Schema.Int,
  availableAccounts: Schema.Int,
  busyAccounts: Schema.Int,
  cooldownAccounts: Schema.Int,
  errorAccounts: Schema.Int,
  inFlightRequests: Schema.Int,
  queuedRequests: Schema.Int,
  totalRequests: Schema.Int,
  successfulRequests: Schema.Int,
  failedRequests: Schema.Int,
  rateLimitHits: Schema.Int,
  accounts: Schema.Array(AccountInfo),
}).annotate({ identifier: "IntegrationPool.IntegrationSummary" })
export type IntegrationSummary = typeof IntegrationSummary.Type

export const Overview = Schema.Struct({
  defaultStrategy: Strategy,
  totalIntegrations: Schema.Int,
  totalAccounts: Schema.Int,
  availableAccounts: Schema.Int,
  inFlightRequests: Schema.Int,
  queuedRequests: Schema.Int,
  pools: Schema.Array(IntegrationSummary),
}).annotate({ identifier: "IntegrationPool.Overview" })
export type Overview = typeof Overview.Type

export const AccountPatch = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  priority: Schema.optional(Schema.Int),
  weight: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  maxConcurrency: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  resetHealth: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "IntegrationPool.AccountPatch" })
export type AccountPatch = typeof AccountPatch.Type

export const StrategyInput = Schema.Struct({
  integrationID: Schema.optional(IntegrationID),
  strategy: Strategy,
}).annotate({ identifier: "IntegrationPool.StrategyInput" })
export type StrategyInput = typeof StrategyInput.Type

export const ResetInput = Schema.Struct({
  integrationID: Schema.optional(IntegrationID),
  accountKey: Schema.optional(Schema.String),
  safeOnly: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "IntegrationPool.ResetInput" })
export type ResetInput = typeof ResetInput.Type

export const ActivityKind = Schema.Literals([
  "request_acquired",
  "request_succeeded",
  "request_failed",
  "rate_limit",
  "cooldown_started",
  "cooldown_cleared",
  "rotation",
  "retry",
  "account_updated",
  "strategy_changed",
  "state_reset",
]).annotate({ identifier: "IntegrationPool.ActivityKind" })
export type ActivityKind = typeof ActivityKind.Type

export const ActivityEntry = Schema.Struct({
  id: Schema.String,
  timestamp: Schema.Number,
  kind: ActivityKind,
  integrationID: optional(IntegrationID),
  accountKey: optional(Schema.String),
  maskedAccountID: optional(Schema.String),
  label: optional(Schema.String),
  modelID: optional(Schema.String),
  status: optional(AccountStatus),
  outcome: optional(Schema.Literals(["success", "failure"])),
  durationMs: optional(Schema.Number),
  inputTokens: optional(Schema.Number),
  outputTokens: optional(Schema.Number),
  activeInFlight: optional(Schema.Int),
  poolInFlight: optional(Schema.Int),
  retryAfterMs: optional(Schema.Number),
  cooldownUntil: optional(Schema.Number),
  scopeType: optional(CooldownScopeType),
  scopeKey: optional(Schema.String),
  errorKind: optional(Schema.String),
  attempt: optional(Schema.Int),
  strategy: optional(Strategy),
  fromAccount: optional(Schema.String),
  toAccount: optional(Schema.String),
  rateLimitRemainingRequests: optional(Schema.NullOr(Schema.Number)),
  rateLimitRemainingTokens: optional(Schema.NullOr(Schema.Number)),
  reason: optional(Schema.String),
  message: optional(Schema.String),
}).annotate({ identifier: "IntegrationPool.ActivityEntry" })
export type ActivityEntry = typeof ActivityEntry.Type

const Updated = ephemeral({
  type: "pool.updated",
  identifier: "IntegrationPool.Event.Updated",
  schema: {
    integrationID: optional(IntegrationID),
    accountKey: optional(Schema.String),
  },
})

const Activity = ephemeral({
  type: "pool.activity",
  identifier: "IntegrationPool.Event.Activity",
  schema: {
    entry: ActivityEntry,
  },
})

export const Event = {
  Updated,
  Activity,
  Definitions: inventory(Updated, Activity),
}
