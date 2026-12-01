import type {
  IntegrationPoolAccountInfo,
  IntegrationPoolStrategy,
  SessionStatsInfo,
} from "@opencode/client"

export type DashboardCooldownScope = {
  readonly scopeType: "account" | "model" | "project" | "quota_pool"
  readonly scopeKey: string
  readonly cooldownUntil: number
  readonly kind: string
  readonly message: string | null
}

export type DashboardOverviewSummary = {
  readonly totalAccounts: number
  readonly totalIntegrations: number
  readonly readyAccounts: number
  readonly busyAccounts: number
  readonly cooldownAccounts: number
  readonly errorAccounts: number
  readonly disabledAccounts: number
  readonly inFlightRequests: number
  readonly queuedRequests: number
  readonly totalRequests: number
  readonly successfulRequests: number
  readonly failedRequests: number
  readonly rateLimitHits: number
  readonly totalInputTokens: number
  readonly totalOutputTokens: number
  readonly defaultStrategy: IntegrationPoolStrategy
  readonly updatedAt: number
}

export type DashboardAccount = {
  readonly accountKey: string
  readonly maskedAccountID: string
  readonly integrationID: string
  readonly providerName: string
  readonly label: string
  readonly email?: string
  readonly source: "credential" | "env"
  readonly credentialID: string | null
  readonly envVar: string | null
  readonly authType: "oauth" | "key" | "external" | "env" | null
  readonly methodID: string | null
  readonly enabled: boolean
  readonly activeInStore: boolean
  readonly authStatus: "connected" | "needs_auth" | "env_configured"
  readonly authMessage?: string
  readonly status: IntegrationPoolAccountInfo["status"]
  readonly priority: number
  readonly weight: number
  readonly maxConcurrency: number | null
  readonly inFlight: number
  readonly queued: number
  readonly activeSessions: number
  readonly cooldownUntil: number | null
  readonly cooldownRemainingMs: number
  readonly scopedCooldowns: ReadonlyArray<DashboardCooldownScope>
  readonly safeToReset: boolean
  readonly resetPolicyReason: string
  readonly consecutiveFailures: number
  readonly totalRequests: number
  readonly successfulRequests: number
  readonly failedRequests: number
  readonly rateLimitHits: number
  readonly totalInputTokens: number
  readonly totalOutputTokens: number
  readonly lastUsedAt: number | null
  readonly lastErrorCode: string | null
  readonly lastErrorMessage: string | null
  readonly rateLimitRemainingRequests: number | null
  readonly rateLimitRemainingTokens: number | null
  readonly rateLimitResetAt: number | null
}

export type DashboardFormValue = string | number | boolean | ReadonlyArray<string>

export type DashboardFormOption = {
  readonly value: string
  readonly label: string
  readonly description?: string
}

export type DashboardFormWhen = {
  readonly key: string
  readonly op: "eq" | "neq"
  readonly value: string | number | boolean
}

export type DashboardFormField = {
  readonly id: string
  readonly type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external"
  readonly label?: string
  readonly description?: string
  readonly placeholder?: string
  readonly required?: boolean
  readonly hidden?: boolean
  readonly default?: DashboardFormValue
  readonly format?: "email" | "uri" | "date" | "date-time"
  readonly custom?: boolean
  readonly options?: ReadonlyArray<DashboardFormOption>
  readonly minLength?: number
  readonly maxLength?: number
  readonly minimum?: number
  readonly maximum?: number
  readonly pattern?: string
  readonly minItems?: number
  readonly maxItems?: number
  readonly url?: string
  readonly when?: ReadonlyArray<DashboardFormWhen>
  readonly secret?: boolean
}

export type DashboardIntegrationMethod =
  | {
      readonly type: "oauth"
      readonly id: string
      readonly label: string
      readonly form?: ReadonlyArray<DashboardFormField>
    }
  | {
      readonly type: "key"
      readonly label?: string
      readonly form?: ReadonlyArray<DashboardFormField>
    }
  | {
      readonly type: "external"
      readonly id: string
      readonly label: string
      readonly form?: ReadonlyArray<DashboardFormField>
    }
  | {
      readonly type: "command"
      readonly id: string
      readonly label: string
    }
  | {
      readonly type: "env"
      readonly names: ReadonlyArray<string>
    }

export type DashboardIntegration = {
  readonly id: string
  readonly name: string
  readonly methods: ReadonlyArray<DashboardIntegrationMethod>
  readonly strategy: IntegrationPoolStrategy
  readonly totalAccounts: number
  readonly enabledAccounts: number
  readonly availableAccounts: number
  readonly busyAccounts: number
  readonly cooldownAccounts: number
  readonly errorAccounts: number
  readonly inFlightRequests: number
  readonly queuedRequests: number
  readonly totalRequests: number
  readonly successfulRequests: number
  readonly failedRequests: number
  readonly rateLimitHits: number
  readonly accounts: ReadonlyArray<DashboardAccount>
}

export type DashboardPoolSummary = {
  readonly defaultStrategy: IntegrationPoolStrategy
  readonly totalIntegrations: number
  readonly totalAccounts: number
  readonly availableAccounts: number
  readonly inFlightRequests: number
  readonly queuedRequests: number
  readonly concurrentActiveAccounts: number
  readonly multiAccountParallelActive: boolean
  readonly integrations: ReadonlyArray<DashboardIntegration>
}

export type DashboardActivityItem = {
  readonly id: string
  readonly timestamp: number
  readonly kind:
    | "request_acquired"
    | "request_succeeded"
    | "request_failed"
    | "rate_limit"
    | "cooldown_started"
    | "cooldown_cleared"
    | "rotation"
    | "retry"
    | "account_updated"
    | "strategy_changed"
    | "state_reset"
  readonly integrationID?: string
  readonly accountKey?: string
  readonly maskedAccountID?: string
  readonly label?: string
  readonly modelID?: string
  readonly status?: IntegrationPoolAccountInfo["status"]
  readonly outcome?: "success" | "failure"
  readonly durationMs?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly activeInFlight?: number
  readonly poolInFlight?: number
  readonly retryAfterMs?: number
  readonly cooldownUntil?: number
  readonly scopeType?: DashboardCooldownScope["scopeType"]
  readonly scopeKey?: string
  readonly errorKind?: string
  readonly attempt?: number
  readonly strategy?: IntegrationPoolStrategy
  readonly fromAccount?: string
  readonly toAccount?: string
  readonly rateLimitRemainingRequests?: number | null
  readonly rateLimitRemainingTokens?: number | null
  readonly reason?: string
  readonly message?: string
}

export type DashboardSettings = {
  readonly controlCenterHost: "127.0.0.1"
  readonly controlCenterPort: number
  readonly controlCenterUrl: string
  readonly backendUrl: string
  readonly backendVersion: string
  readonly publicMode: boolean
  readonly databasePath?: string
  readonly logDirectory?: string
  readonly defaultStrategy: IntegrationPoolStrategy
  readonly security: {
    readonly localhostOnly: true
    readonly csrfProtected: true
    readonly httpOnlySessionCookie: true
    readonly secretsRedacted: true
  }
  readonly safeConfig: {
    readonly default_agent?: string
    readonly model?: string
    readonly small_model?: string
    readonly share?: string
    readonly autoupdate?: boolean | string
  }
}

export type DashboardModelStatus =
  | "active"
  | "ready"
  | "cooldown"
  | "deprecated"
  | "unavailable"
  | "auth_error"
  | "disconnected"
  | "disabled"

export type DashboardModelInfo = {
  readonly id: string
  readonly modelID: string
  readonly providerID: string
  readonly providerName: string
  readonly integrationID: string
  readonly name: string
  readonly family?: string
  readonly catalogStatus: "alpha" | "beta" | "deprecated" | "active"
  readonly enabled: boolean
  readonly connected: boolean
  readonly isDefault: boolean
  readonly isSmallDefault: boolean
  readonly status: DashboardModelStatus
  readonly verified: boolean
  readonly reason: string | null
  readonly readyAccounts: number
  readonly totalAccounts: number
  readonly cooldownUntil: number | null
  readonly cooldownRemainingMs: number
  readonly lastCheckedAt: number | null
  readonly lastLatencyMs: number | null
  readonly lastError: string | null
  readonly lastAccountMask: string | null
  readonly lastSource: "probe" | "runtime" | null
  readonly contextLimit: number
  readonly outputLimit: number
  readonly free: boolean
}

export type DashboardModelsSummary = {
  readonly defaultModel: string | null
  readonly smallModel: string | null
  readonly counts: {
    readonly total: number
    readonly active: number
    readonly ready: number
    readonly cooldown: number
    readonly deprecated: number
    readonly unavailable: number
    readonly authError: number
    readonly disconnected: number
    readonly disabled: number
    readonly verified: number
  }
  readonly models: ReadonlyArray<DashboardModelInfo>
  readonly updatedAt: number
}

export type DashboardStateSnapshot = {
  readonly timestamp: number
  readonly server: {
    readonly url: string
    readonly version: string
    readonly pid: number
    readonly publicMode: boolean
  }
  readonly overview: DashboardOverviewSummary
  readonly accounts: ReadonlyArray<DashboardAccount>
  readonly integrations: ReadonlyArray<DashboardIntegration>
  readonly pool: DashboardPoolSummary
  readonly models: DashboardModelsSummary
  readonly usage: SessionStatsInfo | null
  readonly settings: DashboardSettings
}

export type DashboardHandshake = {
  readonly csrfToken: string
  readonly version: string
  readonly controlCenterUrl: string
  readonly publicMode: boolean
  readonly timestamp: number
}

export type DashboardWsMessage =
  | { readonly type: "snapshot"; readonly data: DashboardStateSnapshot }
  | { readonly type: "activity"; readonly entry: DashboardActivityItem }
  | { readonly type: "backend_event"; readonly eventType: string; readonly timestamp: number }
  | { readonly type: "heartbeat"; readonly timestamp: number }
