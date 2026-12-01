import type {
  DashboardActivityItem,
  DashboardModelInfo,
  DashboardModelsSummary,
  DashboardStateSnapshot,
} from "../../types"
import { dashboardApi } from "./api"
import {
  renderDailyActivitySvg,
  renderPoolHealthAllocation,
  renderRequestDistributionChart,
  renderTokenUsageChart,
} from "./charts"
import {
  clearAndAppend,
  cooldownSpan,
  emptyState,
  fmtDuration,
  fmtNum,
  fmtRelativeTime,
  fmtTime,
  fmtTokens,
  h,
  kpiCard,
  statusBadge,
} from "./dom"
import { icon, type IconName } from "./icons"
import { openAccountDetailModal, openConnectAccountModal } from "./modals"

export type AppTab = "overview" | "accounts" | "integrations" | "pool" | "models" | "logs" | "usage" | "settings"

export type AppViewActions = {
  readonly openTab: (tab: AppTab) => void
  readonly refresh: () => Promise<void>
  readonly refreshUsage: (days: number) => Promise<void>
  readonly notify: (kind: "ok" | "error", text: string) => void
  readonly clearVisibleLogs: () => void
  readonly exportLogs: (format: "json" | "csv") => void
  readonly togglePauseLogs: () => void
}

export type AccountsFilterState = {
  search: string
  provider: string
  status: string
}

export type IntegrationsFilterState = {
  search: string
  mode: "all" | "connected" | "oauth" | "key"
}

export type LogsFilterState = {
  search: string
  integrationID: string
  accountKey: string
  status: string
  windowMs: number
  paused: boolean
  autoScroll: boolean
}

export type ModelsFilterState = {
  search: string
  providerID: string
  status: "all" | "usable" | "active_verified" | "inactive" | "cooldown" | "disconnected"
  includeDisconnected: boolean
  probing: boolean
  extendedCatalog: DashboardModelsSummary | null
}

function activityIcon(kind: DashboardActivityItem["kind"]): IconName {
  if (kind === "request_succeeded" || kind === "cooldown_cleared") return "check"
  if (kind === "request_failed") return "alert"
  if (kind === "rate_limit" || kind === "cooldown_started") return "clock"
  if (kind === "rotation" || kind === "retry") return "refresh"
  if (kind === "account_updated" || kind === "strategy_changed") return "sliders"
  return "activity"
}

export function renderOverviewView(
  state: DashboardStateSnapshot,
  logs: ReadonlyArray<DashboardActivityItem>,
  actions: AppViewActions,
): HTMLElement {
  const { overview, pool, accounts, models } = state
  const totalTokens = overview.totalInputTokens + overview.totalOutputTokens
  const recentRows = logs.slice(-8).reverse()
  const successRate =
    overview.totalRequests > 0 ? Math.round((overview.successfulRequests / overview.totalRequests) * 100) : 100

  const heroStrip = h(
    "div",
    { className: "card hero-strip" },
    h(
      "div",
      { className: "row-between wrap-gap" },
      h(
        "div",
        { className: "stack-xs" },
        h(
          "div",
          { className: "toolbar-group" },
          state.server.publicMode
            ? statusBadge("cooldown", "PUBLIC / ANONYMOUS")
            : statusBadge("ready", "MULTI-ACCOUNT POOL"),
          h("span", { className: "pill-tag mono" }, `strategy: ${overview.defaultStrategy}`),
          models.defaultModel
            ? h("span", { className: "pill-tag mono" }, `default: ${models.defaultModel}`)
            : null,
        ),
        h(
          "p",
          { className: "card-subtitle" },
          `Control Center bound to ${state.settings.controlCenterUrl} · Backend v${state.server.version} (PID ${state.server.pid})`,
        ),
      ),
      h(
        "div",
        { className: "toolbar-group" },
        h(
          "button",
          {
            className: "btn btn-sm",
            onClick: () => actions.openTab("models"),
          },
          icon("sparkles", 13),
          "Inspect Models",
        ),
        h(
          "button",
          {
            className: "btn btn-primary btn-sm",
            disabled: state.server.publicMode,
            onClick: () =>
              openConnectAccountModal({
                integrations: state.integrations,
                publicMode: state.server.publicMode,
                onConnected: actions.refresh,
                onNotify: actions.notify,
              }),
          },
          icon("plus", 13),
          "Connect Account",
        ),
      ),
    ),
  )

  const kpis = h(
    "div",
    { className: "kpi-grid" },
    kpiCard(
      "Connected Accounts",
      fmtNum(overview.totalAccounts),
      `${overview.readyAccounts} ready · ${overview.busyAccounts} busy · ${overview.totalIntegrations} active provider(s)`,
      "accent",
      "accounts",
    ),
    kpiCard(
      "Active Concurrency",
      fmtNum(overview.inFlightRequests),
      `${pool.concurrentActiveAccounts} concurrent account(s) · ${overview.queuedRequests} queued`,
      overview.inFlightRequests > 0 ? "green" : undefined,
      "pool",
    ),
    kpiCard(
      "Request Outcomes",
      `${successRate}%`,
      `${fmtNum(overview.successfulRequests)} ok · ${fmtNum(overview.failedRequests)} failed · ${fmtNum(overview.rateLimitHits)} 429s`,
      overview.failedRequests > 0 ? "amber" : "green",
      "activity",
    ),
    kpiCard(
      "Pool Token Volume",
      fmtTokens(totalTokens),
      `${fmtTokens(overview.totalInputTokens)} input · ${fmtTokens(overview.totalOutputTokens)} output`,
      "purple",
      "usage",
    ),
    kpiCard(
      "Verified Models",
      fmtNum(models.counts.active),
      `${models.counts.ready} unprobed · ${models.counts.deprecated + models.counts.unavailable + models.counts.authError} issues`,
      models.counts.active > 0 ? "green" : undefined,
      "models",
    ),
  )

  const poolHealthAlert =
    overview.cooldownAccounts > 0 || overview.errorAccounts > 0
      ? h(
          "div",
          { className: "alert alert-warn" },
          h(
            "span",
            { style: "display:inline-flex;align-items:center;gap:8px" },
            icon("alert", 14),
            h(
              "span",
              null,
              h("strong", null, "Pool attention: "),
              `${overview.cooldownAccounts} cooling down, ${overview.errorAccounts} with errors. Healthy accounts stay isolated and continue routing.`,
            ),
          ),
          h(
            "button",
            { className: "btn btn-sm", onClick: () => actions.openTab("pool") },
            "Open Pool Monitor",
          ),
        )
      : null

  return h(
    "div",
    { className: "stack-lg" },
    heroStrip,
    poolHealthAlert,
    kpis,
    h(
      "div",
      { className: "panel-grid" },
      h(
        "div",
        { className: "card" },
        h(
          "div",
          { className: "card-header" },
          h(
            "div",
            { className: "stack-xs" },
            h("h3", { className: "card-title" }, "Account Request Distribution"),
            h("p", { className: "card-subtitle" }, "Success vs error breakdown across pooled credentials"),
          ),
          h("span", { className: "pill-tag mono" }, `${accounts.length} acc`),
        ),
        renderRequestDistributionChart(accounts),
      ),
      h(
        "div",
        { className: "card" },
        h(
          "div",
          { className: "card-header" },
          h(
            "div",
            { className: "stack-xs" },
            h("h3", { className: "card-title" }, "Pool Health & Token Allocation"),
            h("p", { className: "card-subtitle" }, "Account availability breakdown and token share"),
          ),
          pool.multiAccountParallelActive
            ? statusBadge("busy", "parallel active")
            : h("span", { className: "pill-tag mono" }, pool.defaultStrategy),
        ),
        renderPoolHealthAllocation(overview),
        h("div", { className: "divider" }),
        renderTokenUsageChart(accounts),
      ),
    ),
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "card-header" },
        h(
          "div",
          { className: "stack-xs" },
          h("h3", { className: "card-title" }, "Recent Real-Time Activity"),
          h("p", { className: "card-subtitle" }, `${logs.length} buffered backend and pool events`),
        ),
        h(
          "button",
          { className: "btn btn-sm", onClick: () => actions.openTab("logs") },
          "View Full Logs",
          icon("arrowRight", 13),
        ),
      ),
      recentRows.length > 0
        ? h(
            "div",
            { className: "activity-feed" },
            ...recentRows.map((entry) =>
              h(
                "div",
                { className: "activity-row" },
                h(
                  "div",
                  { className: "activity-left" },
                  h("span", { className: "activity-icon-wrap" }, icon(activityIcon(entry.kind), 13)),
                  h("span", { className: "mono muted-text" }, fmtTime(entry.timestamp)),
                  statusBadge(entry.kind),
                  h("span", { className: "mono strong-text" }, entry.integrationID ?? "system"),
                  entry.maskedAccountID
                    ? h("span", { className: "mono muted-text" }, `${entry.label ?? ""} (${entry.maskedAccountID})`)
                    : null,
                  entry.modelID ? h("span", { className: "pill-tag mono" }, entry.modelID) : null,
                ),
                h("span", { className: "muted-text truncate" }, entry.message ?? entry.reason ?? "-"),
              ),
            ),
          )
        : emptyState(
            "No activity recorded yet",
            "Requests, pool rotations, model probes, and credential sync events will stream here live.",
            "activity",
          ),
    ),
  )
}

export function renderAccountsView(
  state: DashboardStateSnapshot,
  actions: AppViewActions,
  filterRef: AccountsFilterState,
): HTMLElement {
  const root = h("div", { className: "stack-md" })
  const tbody = h("tbody")
  const providers = Array.from(new Set(state.accounts.map((a) => a.integrationID))).sort()

  const rebuildRows = () => {
    const q = filterRef.search.trim().toLowerCase()
    const filtered = state.accounts.filter((acc) => {
      if (filterRef.provider !== "all" && acc.integrationID !== filterRef.provider) return false
      if (filterRef.status !== "all" && acc.status !== filterRef.status) return false
      if (!q) return true
      return (
        acc.label.toLowerCase().includes(q) ||
        acc.providerName.toLowerCase().includes(q) ||
        acc.integrationID.toLowerCase().includes(q) ||
        acc.maskedAccountID.toLowerCase().includes(q) ||
        (acc.email?.toLowerCase().includes(q) ?? false)
      )
    })

    if (filtered.length === 0) {
      clearAndAppend(
        tbody,
        h(
          "tr",
          null,
          h(
            "td",
            { colSpan: 11 },
            emptyState(
              state.accounts.length === 0 ? "No accounts connected" : "No matching accounts",
              state.accounts.length === 0
                ? "Connect an OpenCode, Google, OpenAI, Anthropic, or ChatGPT account to route requests."
                : "Adjust your search query or provider/status filter.",
              "accounts",
            ),
          ),
        ),
      )
      return
    }

    clearAndAppend(
      tbody,
      ...filtered.map((acc) => {
        let removeArmed = false
        const removeBtn = acc.credentialID
          ? (h(
              "button",
              {
                className: "btn btn-sm btn-danger",
                disabled: state.server.publicMode,
                title: "Disconnect and remove account",
                onClick: async () => {
                  if (!removeArmed) {
                    removeArmed = true
                    removeBtn!.textContent = "Confirm?"
                    window.setTimeout(() => {
                      if (removeArmed) {
                        removeArmed = false
                        if (removeBtn) removeBtn.textContent = "Remove"
                      }
                    }, 3_500)
                    return
                  }
                  try {
                    await dashboardApi.removeAccount(acc.integrationID, acc.credentialID!)
                    actions.notify("ok", `Removed ${acc.label}.`)
                    await actions.refresh()
                  } catch (e) {
                    actions.notify("error", e instanceof Error ? e.message : "Failed to remove account")
                  }
                },
              },
              "Remove",
            ) as HTMLButtonElement)
          : null

        return h(
          "tr",
          null,
          h(
            "td",
            null,
            h("div", { className: "strong-text" }, acc.providerName),
            h("div", { className: "muted-text mono" }, acc.integrationID),
          ),
          h(
            "td",
            null,
            h("div", { className: "strong-text" }, acc.label),
            acc.email ? h("div", { className: "muted-text mono" }, acc.email) : null,
          ),
          h("td", { className: "mono muted-text" }, acc.maskedAccountID),
          h(
            "td",
            null,
            statusBadge(acc.authStatus),
            acc.authMessage ? h("div", { className: "muted-text truncate", title: acc.authMessage }, acc.authMessage) : null,
          ),
          h("td", null, statusBadge(acc.status)),
          h("td", null, cooldownSpan(acc)),
          h("td", { className: "mono", style: "white-space:nowrap" }, `${acc.inFlight} / ${acc.totalRequests}`),
          h("td", { className: "mono", style: "white-space:nowrap" }, fmtTokens(acc.totalInputTokens + acc.totalOutputTokens)),
          h("td", { className: "mono muted-text", style: "white-space:nowrap" }, fmtRelativeTime(acc.lastUsedAt)),
          h("td", { className: "muted-text truncate", title: acc.lastErrorMessage ?? "" }, acc.lastErrorMessage ?? "-"),
          h(
            "td",
            null,
            h(
              "div",
              { className: "toolbar-group" },
              h(
                "button",
                {
                  className: "btn btn-sm",
                  onClick: () =>
                    openAccountDetailModal({
                      account: acc,
                      publicMode: state.server.publicMode,
                      onChanged: actions.refresh,
                      onNotify: actions.notify,
                    }),
                },
                "Detail",
              ),
              h(
                "button",
                {
                  className: "btn btn-sm",
                  disabled: state.server.publicMode,
                  onClick: async () => {
                    try {
                      await dashboardApi.updateAccount(acc.integrationID, {
                        accountKey: acc.accountKey,
                        enabled: !acc.enabled,
                      })
                      actions.notify("ok", `${acc.enabled ? "Disabled" : "Enabled"} ${acc.label}.`)
                      await actions.refresh()
                    } catch (e) {
                      actions.notify("error", e instanceof Error ? e.message : "Toggle failed")
                    }
                  },
                },
                acc.enabled ? "Disable" : "Enable",
              ),
              h(
                "button",
                {
                  className: "btn btn-sm",
                  disabled: state.server.publicMode || !acc.safeToReset,
                  title: acc.resetPolicyReason,
                  onClick: async () => {
                    try {
                      await dashboardApi.resetAccountCooldownSafe(acc.integrationID, acc.accountKey)
                      actions.notify("ok", `Reset transient state for ${acc.label}.`)
                      await actions.refresh()
                    } catch (e) {
                      actions.notify("error", e instanceof Error ? e.message : "Policy rejected cooldown reset")
                    }
                  },
                },
                "Reset",
              ),
              removeBtn,
            ),
          ),
        )
      }),
    )
  }

  rebuildRows()

  root.appendChild(
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "toolbar" },
        h(
          "div",
          { className: "toolbar-group" },
          h(
            "div",
            { className: "input-icon-wrap" },
            icon("search", 14),
            h("input", {
              className: "input input-with-icon",
              type: "search",
              value: filterRef.search,
              placeholder: "Search account label, email, provider...",
              onInput: (e: Event) => {
                filterRef.search = (e.target as HTMLInputElement).value
                rebuildRows()
              },
            }),
          ),
          h(
            "select",
            {
              className: "select",
              onChange: (e: Event) => {
                filterRef.provider = (e.target as HTMLSelectElement).value
                rebuildRows()
              },
            },
            h("option", { value: "all", selected: filterRef.provider === "all" }, "All Providers"),
            ...providers.map((p) => h("option", { value: p, selected: filterRef.provider === p }, p)),
          ),
          h(
            "select",
            {
              className: "select",
              onChange: (e: Event) => {
                filterRef.status = (e.target as HTMLSelectElement).value
                rebuildRows()
              },
            },
            ...["all", "ready", "busy", "cooldown", "rate_limited", "quota_exceeded", "auth_error", "disabled"].map((s) =>
              h("option", { value: s, selected: filterRef.status === s }, s === "all" ? "All Statuses" : s),
            ),
          ),
        ),
        h(
          "div",
          { className: "toolbar-group" },
          h(
            "button",
            {
              className: "btn",
              onClick: async () => {
                try {
                  await dashboardApi.refreshAccounts()
                  actions.notify("ok", "Synchronized account statuses from backend.")
                } catch (e) {
                  actions.notify("error", e instanceof Error ? e.message : "Failed to refresh status")
                }
              },
            },
            icon("refresh", 14),
            "Refresh Status",
          ),
          h(
            "button",
            {
              className: "btn btn-primary",
              disabled: state.server.publicMode,
              onClick: () =>
                openConnectAccountModal({
                  integrations: state.integrations,
                  publicMode: state.server.publicMode,
                  onConnected: actions.refresh,
                  onNotify: actions.notify,
                }),
            },
            icon("plus", 14),
            "Connect New Account",
          ),
        ),
      ),
      h(
        "div",
        { className: "table-wrap", style: "margin-top:12px" },
        h(
          "table",
          null,
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("th", null, "Provider"),
              h("th", null, "Account / Email"),
              h("th", null, "Masked ID"),
              h("th", null, "Auth"),
              h("th", null, "Pool Status"),
              h("th", null, "Cooldown"),
              h("th", null, "Requests"),
              h("th", null, "Tokens"),
              h("th", null, "Last Used"),
              h("th", null, "Last Error"),
              h("th", null, "Actions"),
            ),
          ),
          tbody,
        ),
      ),
    ),
  )

  return root
}

const FEATURED_PROVIDERS = new Map<string, number>([
  ["opencode", 0],
  ["opencode-go", 1],
  ["google", 2],
  ["anthropic", 3],
  ["openai", 4],
  ["chatgpt", 5],
  ["github-copilot", 6],
])

export function renderIntegrationsView(
  state: DashboardStateSnapshot,
  actions: AppViewActions,
  filterRef: IntegrationsFilterState = { search: "", mode: "all" },
): HTMLElement {
  const root = h("div", { className: "stack-md" })
  const grid = h("div", { className: "panel-grid" })
  const countPill = h("span", { className: "pill-tag mono" })

  const sortedAll = [...state.integrations].sort((a, b) => {
    if (b.totalAccounts !== a.totalAccounts) return b.totalAccounts - a.totalAccounts
    const fa = FEATURED_PROVIDERS.get(a.id) ?? 999
    const fb = FEATURED_PROVIDERS.get(b.id) ?? 999
    if (fa !== fb) return fa - fb
    const oauthA = a.methods.some((m) => m.type === "oauth") ? 1 : 0
    const oauthB = b.methods.some((m) => m.type === "oauth") ? 1 : 0
    if (oauthB !== oauthA) return oauthB - oauthA
    return a.name.localeCompare(b.name)
  })

  const rebuildCards = () => {
    const q = filterRef.search.trim().toLowerCase()
    const filtered = sortedAll.filter((integration) => {
      if (filterRef.mode === "connected" && integration.totalAccounts === 0) return false
      if (filterRef.mode === "oauth" && !integration.methods.some((m) => m.type === "oauth")) return false
      if (filterRef.mode === "key" && !integration.methods.some((m) => m.type === "key")) return false
      if (!q) return true
      return integration.name.toLowerCase().includes(q) || integration.id.toLowerCase().includes(q)
    })

    const shown = q || filterRef.mode !== "all" ? filtered : filtered.slice(0, 48)
    countPill.textContent =
      shown.length < filtered.length ? `${shown.length} of ${filtered.length} providers` : `${filtered.length} providers`

    if (shown.length === 0) {
      clearAndAppend(
        grid,
        h(
          "div",
          { className: "card", style: "grid-column:1/-1" },
          emptyState("No matching integrations", "Try clearing your provider filter or search term.", "integrations"),
        ),
      )
      return
    }

    clearAndAppend(
      grid,
      ...shown.map((integration) => {
        const oauthMethod = integration.methods.find((m): m is Extract<typeof m, { type: "oauth" }> => m.type === "oauth")
        const hasInteractive = integration.methods.some((m) => m.type !== "env")
        return h(
          "div",
          { className: "card integration-card" },
          h(
            "div",
            { className: "card-header" },
            h(
              "div",
              { className: "stack-xs" },
              h(
                "div",
                { className: "toolbar-group" },
                h("h3", { className: "card-title" }, integration.name),
                integration.totalAccounts > 0
                  ? statusBadge("ready", `${integration.availableAccounts}/${integration.totalAccounts} ready`)
                  : null,
              ),
              h("div", { className: "card-subtitle mono" }, `${integration.id} · ${integration.strategy}`),
            ),
            hasInteractive
              ? h(
                  "div",
                  { className: "toolbar-group" },
                  oauthMethod
                    ? h(
                        "button",
                        {
                          className: "btn btn-primary btn-sm",
                          disabled: state.server.publicMode,
                          onClick: () =>
                            openConnectAccountModal({
                              integrations: state.integrations,
                              defaultIntegrationID: integration.id,
                              defaultMethodID: oauthMethod.id,
                              publicMode: state.server.publicMode,
                              onConnected: actions.refresh,
                              onNotify: actions.notify,
                            }),
                        },
                        icon("external", 12),
                        integration.totalAccounts > 0 ? "Add OAuth" : "OAuth Login",
                      )
                    : null,
                  !oauthMethod || integration.methods.filter((m) => m.type !== "env").length > 1
                    ? h(
                        "button",
                        {
                          className: oauthMethod ? "btn btn-sm" : "btn btn-primary btn-sm",
                          disabled: state.server.publicMode,
                          onClick: () =>
                            openConnectAccountModal({
                              integrations: state.integrations,
                              defaultIntegrationID: integration.id,
                              publicMode: state.server.publicMode,
                              onConnected: actions.refresh,
                              onNotify: actions.notify,
                            }),
                        },
                        icon("plus", 12),
                        oauthMethod ? "Other Method" : integration.totalAccounts > 0 ? "Add Account" : "Connect",
                      )
                    : null,
                )
              : null,
          ),
          h(
            "div",
            { className: "toolbar-group" },
            ...integration.methods.map((m) =>
              h(
                "span",
                { className: `pill-tag mono${m.type === "oauth" ? " pill-accent" : ""}` },
                m.type === "env" ? `env:${m.names.join(",")}` : m.type === "oauth" ? `oauth:${m.label}` : m.type,
              ),
            ),
          ),
          integration.accounts.length > 0
            ? h(
                "div",
                { className: "stack-xs" },
                ...integration.accounts.map((acc) =>
                  h(
                    "div",
                    { className: "activity-row" },
                    h(
                      "div",
                      { className: "activity-left" },
                      statusBadge(acc.status),
                      h("span", { className: "strong-text" }, acc.label),
                      h("span", { className: "muted-text mono" }, acc.maskedAccountID),
                    ),
                    h(
                      "div",
                      { className: "toolbar-group" },
                      h(
                        "button",
                        {
                          className: "btn btn-sm",
                          onClick: () =>
                            openAccountDetailModal({
                              account: acc,
                              publicMode: state.server.publicMode,
                              onChanged: actions.refresh,
                              onNotify: actions.notify,
                            }),
                        },
                        "Detail",
                      ),
                      h(
                        "button",
                        {
                          className: "btn btn-sm",
                          disabled: state.server.publicMode,
                          onClick: async () => {
                            try {
                              await dashboardApi.updateAccount(acc.integrationID, {
                                accountKey: acc.accountKey,
                                enabled: !acc.enabled,
                              })
                              await actions.refresh()
                            } catch (e) {
                              actions.notify("error", e instanceof Error ? e.message : "Failed to toggle")
                            }
                          },
                        },
                        acc.enabled ? "Disable" : "Enable",
                      ),
                    ),
                  ),
                ),
              )
            : h("div", { className: "muted-text" }, "No accounts connected for this provider."),
        )
      }),
    )
  }

  rebuildCards()

  root.append(
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "toolbar" },
        h(
          "div",
          { className: "toolbar-group" },
          h(
            "div",
            { className: "input-icon-wrap" },
            icon("search", 14),
            h("input", {
              className: "input input-with-icon",
              type: "search",
              value: filterRef.search,
              placeholder: "Search providers (opencode, openai, anthropic, google...)",
              onInput: (e: Event) => {
                filterRef.search = (e.target as HTMLInputElement).value
                rebuildCards()
              },
            }),
          ),
          h(
            "div",
            { className: "seg-group" },
            ...(
              [
                ["all", "All"],
                ["connected", "Connected"],
                ["oauth", "OAuth"],
                ["key", "API Key"],
              ] as const
            ).map(([modeVal, text]) =>
              h(
                "button",
                {
                  className: filterRef.mode === modeVal ? "seg-btn is-active" : "seg-btn",
                  type: "button",
                  onClick: () => {
                    filterRef.mode = modeVal
                    actions.openTab("integrations")
                  },
                },
                text,
              ),
            ),
          ),
        ),
        h(
          "div",
          { className: "toolbar-group" },
          countPill,
          h(
            "button",
            {
              className: "btn btn-primary btn-sm",
              disabled: state.server.publicMode,
              onClick: () =>
                openConnectAccountModal({
                  integrations: state.integrations,
                  publicMode: state.server.publicMode,
                  onConnected: actions.refresh,
                  onNotify: actions.notify,
                }),
            },
            icon("plus", 13),
            "Connect New",
          ),
        ),
      ),
    ),
    grid,
  )

  return root
}

export function renderPoolView(
  state: DashboardStateSnapshot,
  logs: ReadonlyArray<DashboardActivityItem>,
  actions: AppViewActions,
): HTMLElement {
  const rotations = logs.filter((l) => l.kind === "rotation" || l.kind === "retry").slice(-15).reverse()

  const strategySelect = h(
    "select",
    {
      className: "select",
      disabled: state.server.publicMode,
      onChange: async (e: Event) => {
        const strategy = (e.target as HTMLSelectElement).value as "least_loaded" | "round_robin" | "priority"
        try {
          await dashboardApi.setStrategy({ strategy })
          actions.notify("ok", `Global pool strategy updated to ${strategy}.`)
          await actions.refresh()
        } catch (err) {
          actions.notify("error", err instanceof Error ? err.message : "Strategy change failed")
        }
      },
    },
    ...(["least_loaded", "round_robin", "priority"] as const).map((st) =>
      h("option", { value: st, selected: state.pool.defaultStrategy === st }, st),
    ),
  )

  return h(
    "div",
    { className: "stack-lg" },
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "toolbar" },
        h(
          "div",
          { className: "stack-xs" },
          h(
            "div",
            { className: "toolbar-group" },
            h("h3", { className: "card-title" }, "Multi-Account Concurrency & Scheduler"),
            state.pool.multiAccountParallelActive ? statusBadge("busy", "parallel execution") : null,
          ),
          h(
            "div",
            { className: "card-subtitle mono" },
            `${state.pool.concurrentActiveAccounts} concurrent account(s) · ${state.pool.inFlightRequests} in-flight · ${state.pool.queuedRequests} queued`,
          ),
        ),
        h(
          "div",
          { className: "toolbar-group" },
          h("span", { className: "form-label" }, "Global Strategy"),
          strategySelect,
          h(
            "button",
            {
              className: "btn",
              disabled: state.server.publicMode,
              onClick: async () => {
                try {
                  await dashboardApi.resetPoolSafe({})
                  actions.notify("ok", "Safely reset recoverable pool states.")
                  await actions.refresh()
                } catch (err) {
                  actions.notify("error", err instanceof Error ? err.message : "Safe reset blocked by active provider cooldowns")
                }
              },
            },
            icon("refresh", 14),
            "Safe Policy Reset",
          ),
        ),
      ),
    ),
    ...(state.pool.integrations.length > 0
      ? state.pool.integrations.map((poolInt) =>
          h(
            "div",
            { className: "card" },
            h(
              "div",
              { className: "card-header" },
              h(
                "div",
                { className: "stack-xs" },
                h("h3", { className: "card-title" }, `${poolInt.name} (${poolInt.id})`),
                h(
                  "div",
                  { className: "card-subtitle mono" },
                  `${poolInt.availableAccounts}/${poolInt.totalAccounts} ready · ${poolInt.inFlightRequests} active · ${poolInt.queuedRequests} queued · ${poolInt.successfulRequests} ok · ${poolInt.failedRequests} err · ${poolInt.rateLimitHits} 429s`,
                ),
              ),
              h(
                "div",
                { className: "toolbar-group" },
                h(
                  "select",
                  {
                    className: "select",
                    disabled: state.server.publicMode,
                    onChange: async (e: Event) => {
                      const strategy = (e.target as HTMLSelectElement).value as "least_loaded" | "round_robin" | "priority"
                      try {
                        await dashboardApi.setStrategy({ integrationID: poolInt.id, strategy })
                        actions.notify("ok", `${poolInt.name} strategy set to ${strategy}.`)
                        await actions.refresh()
                      } catch (err) {
                        actions.notify("error", err instanceof Error ? err.message : "Failed to update strategy")
                      }
                    },
                  },
                  ...(["least_loaded", "round_robin", "priority"] as const).map((st) =>
                    h("option", { value: st, selected: poolInt.strategy === st }, st),
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "lane-grid" },
              ...poolInt.accounts.map((acc) =>
                h(
                  "div",
                  { className: `lane-card${acc.inFlight > 0 ? " is-busy" : ""}` },
                  h(
                    "div",
                    { className: "row-between" },
                    h("strong", { className: "strong-text" }, acc.label),
                    statusBadge(acc.status, acc.inFlight > 0 ? `handling ${acc.inFlight} req` : acc.status),
                  ),
                  h("div", { className: "muted-text mono" }, `${acc.maskedAccountID} · p=${acc.priority} w=${acc.weight}`),
                  h(
                    "div",
                    { className: "row-between mono", style: "font-size:12px" },
                    h("span", null, `Active: ${acc.inFlight}`),
                    h("span", null, `Total: ${acc.totalRequests}`),
                    h("span", null, `OK/Err: ${acc.successfulRequests}/${acc.failedRequests}`),
                  ),
                  acc.cooldownRemainingMs > 0 || acc.scopedCooldowns.length > 0
                    ? h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Cooldown"), cooldownSpan(acc))
                    : null,
                  ...acc.scopedCooldowns.map((sc) =>
                    h(
                      "div",
                      { className: "badge badge-amber" },
                      `${sc.scopeType}:${sc.scopeKey} (${fmtDuration(sc.cooldownUntil - Date.now())})`,
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : [
          h(
            "div",
            { className: "card" },
            emptyState("No pooled accounts registered", "Connect at least one account under Accounts or Integrations.", "pool"),
          ),
        ]),
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "card-header" },
        h("h3", { className: "card-title" }, "Account Rotation & Failover History"),
        h("span", { className: "card-subtitle" }, "Switch and retry transitions"),
      ),
      rotations.length > 0
        ? h(
            "div",
            { className: "activity-feed" },
            ...rotations.map((r) =>
              h(
                "div",
                { className: "activity-row" },
                h(
                  "div",
                  { className: "activity-left" },
                  h("span", { className: "mono muted-text" }, fmtTime(r.timestamp)),
                  statusBadge(r.kind),
                  h("span", { className: "mono strong-text" }, r.integrationID ?? "-"),
                  r.fromAccount ? h("span", { className: "mono" }, `${r.fromAccount}${r.toAccount ? ` -> ${r.toAccount}` : ""}`) : null,
                  r.modelID ? h("span", { className: "pill-tag mono" }, r.modelID) : null,
                ),
                h("span", { className: "muted-text truncate" }, r.message ?? r.reason ?? "-"),
              ),
            ),
          )
        : emptyState("No rotations yet", "Account switchovers and retry failover transitions appear here automatically.", "refresh"),
    ),
  )
}

function modelStatusBadge(model: DashboardModelInfo): HTMLElement {
  if (model.status === "active") return statusBadge("active", "active (verified)")
  if (model.status === "ready") return statusBadge("model_ready", "ready (unprobed)")
  if (model.status === "cooldown" && model.cooldownRemainingMs > 0) {
    const target = model.cooldownUntil ?? Date.now() + model.cooldownRemainingMs
    return h(
      "span",
      { className: "badge badge-amber" },
      h("span", { className: "dot" }),
      "cooldown (",
      h("span", { "data-cooldown-until": String(target) }, fmtDuration(model.cooldownRemainingMs)),
      ")",
    )
  }
  return statusBadge(model.status)
}

export function renderModelsView(
  state: DashboardStateSnapshot,
  actions: AppViewActions,
  filterRef: ModelsFilterState,
): HTMLElement {
  const root = h("div", { className: "stack-md" })
  const activeSummary: DashboardModelsSummary =
    filterRef.includeDisconnected && filterRef.extendedCatalog ? filterRef.extendedCatalog : state.models
  const summaryCounts = activeSummary.counts

  const defaultEntry = activeSummary.models.find((m) => m.isDefault)
  const brokenDefaultAlert =
    defaultEntry && (defaultEntry.status === "deprecated" || defaultEntry.status === "unavailable" || defaultEntry.status === "auth_error")
      ? h(
          "div",
          { className: "alert alert-error" },
          h(
            "span",
            { style: "display:inline-flex;align-items:center;gap:8px" },
            icon("alert", 14),
            h(
              "span",
              null,
              h("strong", null, `Default model ${defaultEntry.providerID}/${defaultEntry.id} is ${defaultEntry.status}: `),
              defaultEntry.lastError ?? defaultEntry.reason ?? "Switch to an active model below.",
            ),
          ),
        )
      : null

  const kpiStrip = h(
    "div",
    { className: "kpi-grid" },
    kpiCard(
      "CLI / Session Default",
      activeSummary.defaultModel ?? "(none)",
      `small: ${activeSummary.smallModel ?? "auto"}`,
      "accent",
      "models",
    ),
    kpiCard("Verified Active Models", fmtNum(summaryCounts.active), "confirmed via probe or live request", "green", "check"),
    kpiCard("Ready (Unprobed)", fmtNum(summaryCounts.ready), "connected & enabled", "accent", "sparkles"),
    kpiCard(
      "Cooling Down",
      fmtNum(summaryCounts.cooldown),
      "temporary rate limit / overload",
      summaryCounts.cooldown > 0 ? "amber" : undefined,
      "clock",
    ),
    kpiCard(
      "Deprecated / Unavailable",
      fmtNum(summaryCounts.deprecated + summaryCounts.unavailable + summaryCounts.authError),
      `${summaryCounts.deprecated} deprecated · ${summaryCounts.unavailable} unavailable · ${summaryCounts.authError} auth error`,
      summaryCounts.deprecated + summaryCounts.unavailable > 0 ? "red" : undefined,
      "alert",
    ),
  )

  const tbody = h("tbody")
  const providerList = Array.from(new Set(activeSummary.models.map((m) => m.providerID))).sort()

  const rebuildRows = () => {
    const q = filterRef.search.trim().toLowerCase()
    const filtered = activeSummary.models.filter((m) => {
      if (filterRef.providerID !== "all" && m.providerID !== filterRef.providerID) return false
      if (filterRef.status === "usable" && m.status !== "active" && m.status !== "ready") return false
      else if (filterRef.status === "active_verified" && m.status !== "active") return false
      else if (
        filterRef.status === "inactive" &&
        m.status !== "deprecated" &&
        m.status !== "unavailable" &&
        m.status !== "auth_error" &&
        m.status !== "disabled"
      )
        return false
      else if (filterRef.status === "cooldown" && m.status !== "cooldown") return false
      else if (filterRef.status === "disconnected" && m.status !== "disconnected") return false
      if (!q) return true
      return (
        m.id.toLowerCase().includes(q) ||
        m.providerID.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        (m.lastError ?? "").toLowerCase().includes(q) ||
        (m.reason ?? "").toLowerCase().includes(q)
      )
    })

    if (filtered.length === 0) {
      clearAndAppend(
        tbody,
        h(
          "tr",
          null,
          h("td", { colSpan: 6 }, emptyState("No matching models", "Adjust search or toggle Disconnected Catalog.", "models")),
        ),
      )
      return
    }

    const runProbe = async (payload: { providerID?: string; modelID?: string; includeUnverifiedOnly?: boolean }) => {
      if (filterRef.probing) return
      filterRef.probing = true
      actions.openTab("models")
      try {
        const res = await dashboardApi.probeModels(payload)
        if (filterRef.includeDisconnected) {
          filterRef.extendedCatalog = (await dashboardApi.fetchModels({ includeDisconnected: true })).data
        }
        actions.notify(
          res.data.active > 0 ? "ok" : "error",
          `Probe complete (${res.data.probed} checked): ${res.data.active} active, ${res.data.inactive} inactive.`,
        )
        await actions.refresh()
      } catch (err) {
        actions.notify("error", err instanceof Error ? err.message : "Model probe failed")
      } finally {
        filterRef.probing = false
        await actions.refresh().catch(() => {})
      }
    }

    const rows = filtered.map((m) => {
      const fullId = `${m.providerID}/${m.id}`
      const canProbe = m.connected && m.enabled && !filterRef.probing
      const canDefault = !m.isDefault && m.connected && m.enabled && m.status !== "deprecated" && m.status !== "unavailable"
      const poolText =
        m.totalAccounts > 0
          ? `${m.readyAccounts}/${m.totalAccounts} ready`
          : state.server.publicMode && m.connected
            ? "public mode"
            : m.connected
              ? "direct"
              : "none"
      const lastCheckMain = m.lastLatencyMs !== null ? `${Math.round(m.lastLatencyMs)}ms` : "-"
      const lastCheckSub = m.lastCheckedAt
        ? `${fmtRelativeTime(m.lastCheckedAt)} · ${m.lastSource ?? "probe"}${m.lastAccountMask ? ` · ${m.lastAccountMask}` : ""}`
        : "never probed"
      const detail = m.lastError ?? m.reason ?? "-"

      return h(
        "tr",
        null,
        h(
          "td",
          null,
          h(
            "div",
            { className: "toolbar-group" },
            h("span", { className: "mono strong-text" }, fullId),
            m.isDefault ? h("span", { className: "badge badge-green" }, "DEFAULT") : null,
            m.isSmallDefault ? h("span", { className: "badge badge-purple" }, "SMALL") : null,
            m.free ? h("span", { className: "pill-tag mono" }, "free") : null,
          ),
          h("div", { className: "card-subtitle" }, `${m.name} · ctx ${fmtTokens(m.contextLimit)} · out ${fmtTokens(m.outputLimit)}`),
        ),
        h("td", null, modelStatusBadge(m)),
        h("td", { className: "mono" }, poolText),
        h("td", null, h("div", { className: "mono" }, lastCheckMain), h("div", { className: "card-subtitle" }, lastCheckSub)),
        h("td", null, h("div", { className: "muted-text truncate", title: detail }, detail)),
        h(
          "td",
          null,
          h(
            "div",
            { className: "toolbar-group" },
            h(
              "button",
              {
                className: "btn btn-sm",
                disabled: !canProbe,
                onClick: () => void runProbe({ providerID: m.providerID, modelID: m.id }),
              },
              filterRef.probing ? "..." : "Probe",
            ),
            h(
              "button",
              {
                className: m.isDefault ? "btn btn-sm" : "btn btn-sm btn-primary",
                disabled: !canDefault,
                onClick: async () => {
                  try {
                    await dashboardApi.setDefaultModel({ providerID: m.providerID, modelID: m.id })
                    actions.notify("ok", `Default model synced to ${fullId} (Web + CLI).`)
                    await actions.refresh()
                  } catch (err) {
                    actions.notify("error", err instanceof Error ? err.message : "Failed to set default model")
                  }
                },
              },
              m.isDefault ? "Active Default" : "Set Default",
            ),
          ),
        ),
      )
    })
    clearAndAppend(tbody, ...rows)
  }

  const probeScopeProvider = () => (filterRef.providerID !== "all" ? filterRef.providerID : undefined)

  const searchInput = h("input", {
    className: "input input-with-icon",
    type: "search",
    placeholder: "Search model ID, provider, error...",
    value: filterRef.search,
    onInput: (e: Event) => {
      filterRef.search = (e.target as HTMLInputElement).value
      rebuildRows()
    },
  }) as HTMLInputElement

  const providerSelect = h(
    "select",
    {
      className: "select",
      onChange: (e: Event) => {
        filterRef.providerID = (e.target as HTMLSelectElement).value
        rebuildRows()
      },
    },
    h("option", { value: "all", selected: filterRef.providerID === "all" }, "All Providers"),
    ...providerList.map((id) => h("option", { value: id, selected: filterRef.providerID === id }, id)),
  )

  const statusSelect = h(
    "select",
    {
      className: "select",
      onChange: (e: Event) => {
        filterRef.status = (e.target as HTMLSelectElement).value as ModelsFilterState["status"]
        rebuildRows()
      },
    },
    ...[
      ["all", "All Statuses"],
      ["usable", "Active & Ready Only"],
      ["active_verified", "Verified Active Only"],
      ["inactive", "Deprecated / Unavailable / Error"],
      ["cooldown", "Cooling Down"],
      ["disconnected", "Disconnected"],
    ].map(([val, label]) => h("option", { value: val, selected: filterRef.status === val }, label)),
  )

  const disconnectedCheckbox = h("input", {
    type: "checkbox",
    checked: filterRef.includeDisconnected,
    onChange: async (e: Event) => {
      const checked = (e.target as HTMLInputElement).checked
      filterRef.includeDisconnected = checked
      if (checked) {
        try {
          filterRef.extendedCatalog = (await dashboardApi.fetchModels({ includeDisconnected: true })).data
        } catch (err) {
          actions.notify("error", err instanceof Error ? err.message : "Failed to load catalog models")
        }
      } else {
        filterRef.extendedCatalog = null
      }
      actions.openTab("models")
    },
  })

  const toolbarProbeAll = h(
    "button",
    {
      className: "btn btn-primary btn-sm",
      disabled: filterRef.probing,
      onClick: async () => {
        if (filterRef.probing) return
        filterRef.probing = true
        actions.openTab("models")
        try {
          const res = await dashboardApi.probeModels({ providerID: probeScopeProvider(), limit: 30 })
          if (filterRef.includeDisconnected) {
            filterRef.extendedCatalog = (await dashboardApi.fetchModels({ includeDisconnected: true })).data
          }
          actions.notify(
            res.data.active > 0 ? "ok" : "error",
            `Detected ${res.data.active} active, ${res.data.inactive} inactive (${res.data.probed} probed).`,
          )
          await actions.refresh()
        } catch (err) {
          actions.notify("error", err instanceof Error ? err.message : "Model detection failed")
        } finally {
          filterRef.probing = false
          await actions.refresh().catch(() => {})
        }
      },
    },
    icon("activity", 13),
    filterRef.probing ? "Detecting Active Models..." : "Detect Active Models (Live Probe)",
  )

  const toolbarProbeUnverified = h(
    "button",
    {
      className: "btn btn-sm",
      disabled: filterRef.probing,
      onClick: async () => {
        if (filterRef.probing) return
        filterRef.probing = true
        actions.openTab("models")
        try {
          const res = await dashboardApi.probeModels({
            providerID: probeScopeProvider(),
            includeUnverifiedOnly: true,
            limit: 30,
          })
          if (filterRef.includeDisconnected) {
            filterRef.extendedCatalog = (await dashboardApi.fetchModels({ includeDisconnected: true })).data
          }
          actions.notify("ok", `Checked ${res.data.probed} unverified model(s): ${res.data.active} active, ${res.data.inactive} inactive.`)
          await actions.refresh()
        } catch (err) {
          actions.notify("error", err instanceof Error ? err.message : "Model probe failed")
        } finally {
          filterRef.probing = false
          await actions.refresh().catch(() => {})
        }
      },
    },
    "Probe Unverified",
  )

  rebuildRows()

  root.appendChild(kpiStrip)
  if (brokenDefaultAlert) root.appendChild(brokenDefaultAlert)
  root.appendChild(
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "toolbar" },
        h("div", { className: "toolbar-group" }, h("div", { className: "input-icon-wrap" }, icon("search", 14), searchInput), providerSelect, statusSelect),
        h(
          "div",
          { className: "toolbar-group" },
          h("label", { className: "check-row" }, disconnectedCheckbox, "Show Disconnected Catalog"),
          toolbarProbeUnverified,
          toolbarProbeAll,
        ),
      ),
      h(
        "div",
        { className: "table-wrap", style: "margin-top:12px" },
        h(
          "table",
          null,
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("th", null, "Model"),
              h("th", null, "Live Status"),
              h("th", null, "Pool / Access"),
              h("th", null, "Last Probe"),
              h("th", null, "Reason / Diagnostics"),
              h("th", null, "Actions"),
            ),
          ),
          tbody,
        ),
      ),
    ),
  )

  return root
}

export function createLogsViewController(
  stateProvider: () => DashboardStateSnapshot | null,
  logsProvider: () => ReadonlyArray<DashboardActivityItem>,
  filter: LogsFilterState,
  actions: AppViewActions,
) {
  const container = h("div", { className: "stack-md" })
  const providerSelect = h("select", {
    className: "select",
    onChange: (e: Event) => {
      filter.integrationID = (e.target as HTMLSelectElement).value
      updateRows()
    },
  }) as HTMLSelectElement
  const accountSelect = h("select", {
    className: "select",
    onChange: (e: Event) => {
      filter.accountKey = (e.target as HTMLSelectElement).value
      updateRows()
    },
  }) as HTMLSelectElement
  const pauseBtn = h("button", { className: "btn btn-sm", onClick: () => actions.togglePauseLogs() }) as HTMLButtonElement
  const countBadge = h("span", { className: "pill-tag mono" })
  const viewport = h("div", { className: "logs-viewport" })
  const tbody = h("tbody")

  viewport.appendChild(
    h(
      "table",
      null,
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          h("th", null, "Time"),
          h("th", null, "Event"),
          h("th", null, "Provider"),
          h("th", null, "Account"),
          h("th", null, "Model"),
          h("th", null, "Status / Conc"),
          h("th", null, "Duration"),
          h("th", null, "Tokens"),
          h("th", null, "Details"),
        ),
      ),
      tbody,
    ),
  )

  const syncFilterOptions = () => {
    const state = stateProvider()
    const allLogs = logsProvider()
    const provs = new Set<string>(state?.integrations.map((i) => i.id) ?? [])
    for (const l of allLogs) if (l.integrationID) provs.add(l.integrationID)
    const prevP = filter.integrationID
    clearAndAppend(
      providerSelect,
      h("option", { value: "all", selected: prevP === "all" }, "All Providers"),
      ...Array.from(provs)
        .sort()
        .map((p) => h("option", { value: p, selected: prevP === p }, p)),
    )

    const accs = new Map<string, string>()
    for (const a of state?.accounts ?? []) accs.set(a.accountKey, `${a.label} (${a.maskedAccountID})`)
    for (const l of allLogs) {
      if (l.accountKey && !accs.has(l.accountKey)) {
        accs.set(l.accountKey, `${l.label ?? ""} (${l.maskedAccountID ?? l.accountKey})`)
      }
    }
    const prevA = filter.accountKey
    clearAndAppend(
      accountSelect,
      h("option", { value: "all", selected: prevA === "all" }, "All Accounts"),
      ...Array.from(accs.entries()).map(([k, label]) =>
        h("option", { value: k, selected: prevA === k }, label),
      ),
    )
  }

  const updateRows = () => {
    pauseBtn.replaceChildren(icon(filter.paused ? "play" : "pause", 13), filter.paused ? "Resume" : "Pause")
    pauseBtn.className = filter.paused ? "btn btn-primary btn-sm" : "btn btn-sm"
    const now = Date.now()
    const q = filter.search.trim().toLowerCase()
    const filtered = logsProvider().filter((item) => {
      if (filter.integrationID !== "all" && item.integrationID !== filter.integrationID) return false
      if (filter.accountKey !== "all" && item.accountKey !== filter.accountKey) return false
      if (filter.windowMs > 0 && now - item.timestamp > filter.windowMs) return false
      if (filter.status === "success" && item.outcome !== "success" && item.kind !== "request_succeeded") return false
      if (filter.status === "failure" && item.outcome !== "failure" && item.kind !== "request_failed") return false
      if (filter.status !== "all" && filter.status !== "success" && filter.status !== "failure" && item.kind !== filter.status) {
        return false
      }
      if (!q) return true
      const hay = `${item.kind} ${item.integrationID ?? ""} ${item.label ?? ""} ${item.maskedAccountID ?? ""} ${item.modelID ?? ""} ${item.message ?? ""} ${item.reason ?? ""}`.toLowerCase()
      return hay.includes(q)
    })

    countBadge.textContent = `${filtered.length} visible`
    if (filtered.length === 0) {
      clearAndAppend(
        tbody,
        h("tr", null, h("td", { colSpan: 9 }, emptyState("No log events", "Matching live telemetry events will appear here.", "logs"))),
      )
      return
    }
    clearAndAppend(
      tbody,
      ...filtered.slice(-400).map((item) => {
        const tokensText =
          item.inputTokens !== undefined || item.outputTokens !== undefined
            ? `${item.inputTokens ?? 0} in / ${item.outputTokens ?? 0} out`
            : item.rateLimitRemainingRequests !== undefined && item.rateLimitRemainingRequests !== null
              ? `rem=${item.rateLimitRemainingRequests}`
              : "-"
        const concText =
          item.activeInFlight !== undefined
            ? `${item.status ?? item.outcome ?? ""} · inFlight=${item.activeInFlight}${item.poolInFlight !== undefined ? `/${item.poolInFlight}` : ""}`
            : (item.status ?? item.outcome ?? "-")
        return h(
          "tr",
          null,
          h("td", { className: "mono muted-text", style: "white-space:nowrap" }, fmtTime(item.timestamp)),
          h("td", null, statusBadge(item.kind)),
          h("td", { className: "mono" }, item.integrationID ?? "-"),
          h("td", { className: "mono" }, item.maskedAccountID ? `${item.label ?? ""} (${item.maskedAccountID})` : "-"),
          h("td", { className: "mono" }, item.modelID ?? "-"),
          h("td", { className: "mono" }, concText),
          h("td", { className: "mono" }, item.durationMs !== undefined ? fmtDuration(item.durationMs) : item.retryAfterMs !== undefined ? `wait ${fmtDuration(item.retryAfterMs)}` : "-"),
          h("td", { className: "mono" }, tokensText),
          h("td", { className: "muted-text truncate", title: item.message ?? item.reason ?? "" }, item.message ?? item.reason ?? "-"),
        )
      }),
    )
    if (filter.autoScroll) {
      viewport.scrollTop = viewport.scrollHeight
    }
  }

  container.appendChild(
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "toolbar" },
        h(
          "div",
          { className: "toolbar-group" },
          h(
            "div",
            { className: "input-icon-wrap" },
            icon("search", 14),
            h("input", {
              className: "input input-with-icon",
              type: "search",
              value: filter.search,
              placeholder: "Search logs, model, account, error...",
              onInput: (e: Event) => {
                filter.search = (e.target as HTMLInputElement).value
                updateRows()
              },
            }),
          ),
          providerSelect,
          accountSelect,
          h(
            "select",
            {
              className: "select",
              onChange: (e: Event) => {
                filter.status = (e.target as HTMLSelectElement).value
                updateRows()
              },
            },
            ...[
              ["all", "All Events"],
              ["success", "Succeeded"],
              ["failure", "Failed"],
              ["request_acquired", "Request Acquired"],
              ["rate_limit", "Rate Limit"],
              ["cooldown_started", "Cooldown Started"],
              ["cooldown_cleared", "Cooldown Cleared"],
              ["rotation", "Rotation"],
              ["retry", "Retry"],
            ].map(([val, label]) => h("option", { value: val, selected: filter.status === val }, label)),
          ),
          h(
            "select",
            {
              className: "select",
              onChange: (e: Event) => {
                filter.windowMs = Number((e.target as HTMLSelectElement).value)
                updateRows()
              },
            },
            ...[
              ["0", "All Time"],
              [String(5 * 60_000), "Last 5m"],
              [String(15 * 60_000), "Last 15m"],
              [String(3600_000), "Last 1h"],
              [String(86_400_000), "Last 24h"],
            ].map(([val, label]) => h("option", { value: val, selected: String(filter.windowMs) === val }, label)),
          ),
        ),
        h(
          "div",
          { className: "toolbar-group" },
          countBadge,
          h(
            "label",
            { className: "check-row" },
            h("input", {
              type: "checkbox",
              checked: filter.autoScroll,
              onChange: (e: Event) => {
                filter.autoScroll = (e.target as HTMLInputElement).checked
                updateRows()
              },
            }),
            "Auto-scroll",
          ),
          pauseBtn,
          h("button", { className: "btn btn-sm", onClick: () => actions.clearVisibleLogs() }, "Clear"),
          h("button", { className: "btn btn-sm", onClick: () => actions.exportLogs("json") }, icon("download", 13), "JSON"),
          h("button", { className: "btn btn-sm", onClick: () => actions.exportLogs("csv") }, icon("download", 13), "CSV"),
        ),
      ),
      viewport,
    ),
  )

  return {
    element: container,
    refresh: () => {
      syncFilterOptions()
      updateRows()
    },
  }
}

export function renderUsageView(
  state: DashboardStateSnapshot,
  selectedDays: number,
  actions: AppViewActions,
): HTMLElement {
  const usage: DashboardStateSnapshot["usage"] = state.usage
  const totalSessTokens = usage
    ? usage.tokens.input + usage.tokens.output + usage.tokens.reasoning + usage.tokens.cache.read + usage.tokens.cache.write
    : 0

  return h(
    "div",
    { className: "stack-lg" },
    h(
      "div",
      { className: "card" },
      h(
        "div",
        { className: "toolbar" },
        h(
          "div",
          { className: "stack-xs" },
          h("h3", { className: "card-title" }, "Usage & Token Telemetry"),
          h("p", { className: "card-subtitle" }, "Session steps, model usage, cost estimates, and pooled token throughput"),
        ),
        h(
          "div",
          { className: "seg-group" },
          ...[
            [7, "7 Days"],
            [30, "30 Days"],
            [0, "All Time"],
          ].map(([days, label]) =>
            h(
              "button",
              {
                className: selectedDays === days ? "seg-btn is-active" : "seg-btn",
                onClick: () => void actions.refreshUsage(Number(days)),
              },
              label,
            ),
          ),
        ),
      ),
    ),
    usage
      ? h(
          "div",
          { className: "kpi-grid" },
          kpiCard("Sessions", fmtNum(usage.sessions), `${usage.prompts} prompts · ${usage.steps} steps`, "accent", "activity"),
          kpiCard("Session Tokens", fmtTokens(totalSessTokens), `${fmtTokens(usage.tokens.input)} in · ${fmtTokens(usage.tokens.output)} out`, "accent", "usage"),
          kpiCard("Estimated Cost", `$${usage.cost.toFixed(4)}`, `${usage.activeDays} active days (${usage.streak}d streak)`, "purple", "sparkles"),
          kpiCard("Pool Total Tokens", fmtTokens(state.overview.totalInputTokens + state.overview.totalOutputTokens), `across ${state.overview.totalAccounts} account(s)`, "green", "pool"),
        )
      : h("div", { className: "alert" }, "Session statistics unavailable from backend."),
    usage
      ? h(
          "div",
          { className: "card" },
          h("div", { className: "card-header" }, h("h3", { className: "card-title" }, "Daily Session Activity"), h("span", { className: "card-subtitle" }, "Model execution steps per day")),
          renderDailyActivitySvg(usage.activity),
        )
      : null,
    usage && usage.models.length > 0
      ? h(
          "div",
          { className: "card" },
          h("div", { className: "card-header" }, h("h3", { className: "card-title" }, "Model Breakdown"), h("span", { className: "pill-tag mono" }, `${usage.models.length} models`)),
          h(
            "div",
            { className: "table-wrap" },
            h(
              "table",
              null,
              h("thead", null, h("tr", null, h("th", null, "Model"), h("th", null, "Steps"), h("th", null, "Input"), h("th", null, "Output"), h("th", null, "Cost"))),
              h(
                "tbody",
                null,
                ...usage.models.map((m) =>
                  h(
                    "tr",
                    null,
                    h("td", { className: "mono strong-text" }, `${m.model.providerID}/${m.model.id}`),
                    h("td", { className: "mono" }, fmtNum(m.steps)),
                    h("td", { className: "mono" }, fmtTokens(m.tokens.input)),
                    h("td", { className: "mono" }, fmtTokens(m.tokens.output)),
                    h("td", { className: "mono" }, `$${m.cost.toFixed(4)}`),
                  ),
                ),
              ),
            ),
          ),
        )
      : null,
    h(
      "div",
      { className: "card" },
      h("div", { className: "card-header" }, h("h3", { className: "card-title" }, "Per-Account Token Allocation")),
      renderTokenUsageChart(state.accounts),
    ),
  )
}

export function renderSettingsView(state: DashboardStateSnapshot, actions: AppViewActions): HTMLElement {
  const s = state.settings
  const stratSelect = h(
    "select",
    {
      className: "select",
      disabled: state.server.publicMode,
      onChange: async (e: Event) => {
        const strategy = (e.target as HTMLSelectElement).value as "least_loaded" | "round_robin" | "priority"
        try {
          await dashboardApi.updateSettings({ defaultStrategy: strategy })
          actions.notify("ok", `Default strategy updated to ${strategy}.`)
          await actions.refresh()
        } catch (err) {
          actions.notify("error", err instanceof Error ? err.message : "Failed to save setting")
        }
      },
    },
    ...(["least_loaded", "round_robin", "priority"] as const).map((st) =>
      h("option", { value: st, selected: s.defaultStrategy === st }, st),
    ),
  )

  return h(
    "div",
    { className: "panel-grid" },
    h(
      "div",
      { className: "card" },
      h("div", { className: "card-header" }, h("h3", { className: "card-title" }, "Network & Security Posture"), icon("shield", 16)),
      h(
        "div",
        { className: "kv-list" },
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Control Center Binding"), h("span", { className: "pill-tag mono" }, s.controlCenterUrl)),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Loopback Isolation"), statusBadge("ready", s.security.localhostOnly ? "127.0.0.1 only" : "off")),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "CSRF + Same-Origin Guard"), statusBadge("ready", "enforced")),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "HttpOnly Cookie Session"), statusBadge("ready", "enforced")),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Secret Redaction"), statusBadge("ready", "active")),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Runtime Mode"), s.publicMode ? statusBadge("cooldown", "PUBLIC / ANONYMOUS") : statusBadge("ready", "MULTI-ACCOUNT")),
      ),
    ),
    h(
      "div",
      { className: "card" },
      h("div", { className: "card-header" }, h("h3", { className: "card-title" }, "Backend & Pool Configuration"), icon("server", 16)),
      h(
        "div",
        { className: "kv-list" },
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "SansCode Backend"), h("span", { className: "mono" }, `${s.backendUrl} (v${s.backendVersion})`)),
        s.databasePath ? h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Data / State Directory"), h("span", { className: "mono muted-text truncate", title: s.databasePath }, s.databasePath)) : null,
        s.logDirectory ? h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Log Directory"), h("span", { className: "mono muted-text truncate", title: s.logDirectory }, s.logDirectory)) : null,
        h("div", { className: "form-field" }, h("label", { className: "form-label" }, "Default Pool Strategy"), stratSelect),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Configured Agent"), h("span", { className: "mono" }, s.safeConfig.default_agent ?? "default")),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Primary Model"), h("span", { className: "mono" }, s.safeConfig.model ?? "provider default")),
        h("div", { className: "row-between" }, h("span", { className: "muted-text" }, "Small / Title Model"), h("span", { className: "mono" }, s.safeConfig.small_model ?? "provider default")),
      ),
    ),
  )
}
