import type {
  DashboardActivityItem,
  DashboardFormValue,
  DashboardHandshake,
  DashboardModelsSummary,
  DashboardStateSnapshot,
} from "../../types"

let csrfToken = ""

export function setCsrfToken(token: string) {
  csrfToken = token
}

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase()
  const headers = new Headers(init?.headers ?? {})
  if (method !== "GET" && method !== "HEAD") {
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json")
    if (csrfToken) headers.set("X-SansCode-CSRF", csrfToken)
  }
  const res = await fetch(url, { ...init, headers, credentials: "same-origin" })
  const text = await res.text()
  let parsed: Record<string, unknown> | undefined
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined
  } catch {
    parsed = undefined
  }
  if (!res.ok) {
    const errMsg =
      (parsed && typeof parsed.error === "string" && parsed.error) ||
      (parsed && typeof parsed.message === "string" && parsed.message) ||
      `HTTP ${res.status}`
    throw new Error(errMsg)
  }
  return (parsed ?? {}) as T
}

export type OAuthAttempt = {
  readonly attemptID: string
  readonly url: string
  readonly instructions?: string
  readonly mode: "auto" | "code"
  readonly paste?: boolean
  readonly time?: { readonly created: number; readonly expires: number }
}

export type OAuthStatus = {
  readonly status: "pending" | "complete" | "failed" | "expired"
  readonly message?: string
  readonly time?: { readonly created: number; readonly expires: number }
}

export type CommandAttempt = {
  readonly attemptID: string
  readonly message?: string
  readonly time?: { readonly created: number; readonly expires: number }
}

export type CommandStatus = {
  readonly status: "pending" | "complete" | "failed" | "expired"
  readonly message?: string
}

export const dashboardApi = {
  handshake: () => requestJson<DashboardHandshake>("/api/dashboard/handshake"),

  getState: (days = 30) => requestJson<DashboardStateSnapshot>(`/api/dashboard/state?days=${days}`),

  getLogs: (limit = 300) => requestJson<{ readonly data: ReadonlyArray<DashboardActivityItem> }>(`/api/dashboard/logs?limit=${limit}`),

  openExternalUrl: (url: string) =>
    requestJson<{ readonly ok: true; readonly opened: boolean; readonly error?: string }>("/api/dashboard/open-url", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),

  connectKey: (payload: {
    readonly integrationID: string
    readonly key: string
    readonly label?: string
    readonly answer?: Record<string, DashboardFormValue>
  }) =>
    requestJson<{ readonly ok: true }>("/api/dashboard/accounts/connect/key", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  connectExternal: (payload: {
    readonly integrationID: string
    readonly methodID: string
    readonly label?: string
    readonly answer?: Record<string, DashboardFormValue>
  }) =>
    requestJson<{ readonly ok: true }>("/api/dashboard/accounts/connect/external", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  startOAuth: (payload: {
    readonly integrationID: string
    readonly methodID: string
    readonly label?: string
    readonly answer?: Record<string, DashboardFormValue>
    readonly openBrowser?: boolean
  }) =>
    requestJson<{ readonly data: OAuthAttempt; readonly browserOpened?: boolean; readonly browserError?: string }>(
      "/api/dashboard/accounts/connect/oauth",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  oauthStatus: (integrationID: string, attemptID: string) =>
    requestJson<{ readonly data: OAuthStatus }>(
      `/api/dashboard/accounts/connect/oauth/${encodeURIComponent(integrationID)}/${encodeURIComponent(attemptID)}`,
    ),

  completeOAuth: (integrationID: string, attemptID: string, code: string) =>
    requestJson<{ readonly ok: true }>(
      `/api/dashboard/accounts/connect/oauth/${encodeURIComponent(integrationID)}/${encodeURIComponent(attemptID)}/complete`,
      { method: "POST", body: JSON.stringify({ code }) },
    ),

  cancelOAuth: (integrationID: string, attemptID: string) =>
    requestJson<{ readonly ok: true }>(
      `/api/dashboard/accounts/connect/oauth/${encodeURIComponent(integrationID)}/${encodeURIComponent(attemptID)}/cancel`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  startCommand: (payload: { readonly integrationID: string; readonly methodID: string; readonly label?: string }) =>
    requestJson<{ readonly data: CommandAttempt }>("/api/dashboard/accounts/connect/command", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  commandStatus: (integrationID: string, attemptID: string) =>
    requestJson<{ readonly data: CommandStatus }>(
      `/api/dashboard/accounts/connect/command/${encodeURIComponent(integrationID)}/${encodeURIComponent(attemptID)}`,
    ),

  cancelCommand: (integrationID: string, attemptID: string) =>
    requestJson<{ readonly ok: true }>(
      `/api/dashboard/accounts/connect/command/${encodeURIComponent(integrationID)}/${encodeURIComponent(attemptID)}/cancel`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  refreshAccounts: () =>
    requestJson<{ readonly ok: true; readonly data: DashboardStateSnapshot }>("/api/dashboard/accounts/refresh", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  updateAccount: (
    integrationID: string,
    payload: {
      readonly accountKey: string
      readonly credentialID?: string | null
      readonly label?: string
      readonly enabled?: boolean
      readonly priority?: number
      readonly weight?: number
      readonly maxConcurrency?: number | null
    },
  ) =>
    requestJson<{ readonly ok: true }>(`/api/dashboard/accounts/${encodeURIComponent(integrationID)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  removeAccount: (integrationID: string, credentialID: string) =>
    requestJson<{ readonly ok: true }>(`/api/dashboard/accounts/${encodeURIComponent(integrationID)}`, {
      method: "DELETE",
      body: JSON.stringify({ credentialID }),
    }),

  resetAccountCooldownSafe: (integrationID: string, accountKey: string) =>
    requestJson<{ readonly ok: true }>(`/api/dashboard/accounts/${encodeURIComponent(integrationID)}/reset-cooldown`, {
      method: "POST",
      body: JSON.stringify({ accountKey }),
    }),

  resetPoolSafe: (payload: { readonly integrationID?: string; readonly accountKey?: string }) =>
    requestJson<{ readonly ok: true }>("/api/dashboard/pool/reset", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  setStrategy: (payload: { readonly integrationID?: string; readonly strategy: "least_loaded" | "round_robin" | "priority" }) =>
    requestJson<{ readonly ok: true }>("/api/dashboard/pool/strategy", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  updateSettings: (payload: { readonly defaultStrategy?: "least_loaded" | "round_robin" | "priority" }) =>
    requestJson<{ readonly ok: true }>("/api/dashboard/settings", {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  fetchModels: (params?: { readonly providerID?: string; readonly includeDisconnected?: boolean }) => {
    const qs = new URLSearchParams()
    if (params?.providerID) qs.set("providerID", params.providerID)
    if (params?.includeDisconnected) qs.set("includeDisconnected", "1")
    const q = qs.toString()
    return requestJson<{ readonly data: DashboardModelsSummary }>(`/api/dashboard/models${q ? `?${q}` : ""}`)
  },

  probeModels: (payload: {
    readonly providerID?: string
    readonly modelID?: string
    readonly limit?: number
    readonly includeUnverifiedOnly?: boolean
  }) =>
    requestJson<{
      readonly ok: true
      readonly data: {
        readonly probed: number
        readonly active: number
        readonly inactive: number
        readonly summary: DashboardModelsSummary
      }
    }>("/api/dashboard/models/probe", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  setDefaultModel: (payload: { readonly providerID: string; readonly modelID: string }) =>
    requestJson<{ readonly ok: true; readonly data: DashboardModelsSummary }>("/api/dashboard/models/default", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
}
