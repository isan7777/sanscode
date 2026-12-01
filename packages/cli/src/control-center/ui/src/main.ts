import type { DashboardActivityItem, DashboardStateSnapshot } from "../../types"
import { dashboardApi, setCsrfToken } from "./api"
import { clearAndAppend, fmtDuration, fmtRelativeTime, h, statusBadge } from "./dom"
import { icon, type IconName } from "./icons"
import { openConnectAccountModal } from "./modals"
import {
  type AccountsFilterState,
  type AppTab,
  type AppViewActions,
  type IntegrationsFilterState,
  type LogsFilterState,
  type ModelsFilterState,
  createLogsViewController,
  renderAccountsView,
  renderIntegrationsView,
  renderModelsView,
  renderOverviewView,
  renderPoolView,
  renderSettingsView,
  renderUsageView,
} from "./views"

const NAV_ITEMS: ReadonlyArray<{ readonly id: AppTab; readonly label: string; readonly iconName: IconName }> = [
  { id: "overview", label: "Overview", iconName: "overview" },
  { id: "accounts", label: "Accounts", iconName: "accounts" },
  { id: "integrations", label: "Integrations", iconName: "integrations" },
  { id: "pool", label: "Account Pool", iconName: "pool" },
  { id: "models", label: "Models", iconName: "models" },
  { id: "logs", label: "Live Logs", iconName: "logs" },
  { id: "usage", label: "Usage & Stats", iconName: "usage" },
  { id: "settings", label: "Settings", iconName: "settings" },
]

function validTabFromHash(): AppTab {
  const hash = window.location.hash.replace(/^#/, "") as AppTab
  return NAV_ITEMS.some((i) => i.id === hash) ? hash : "overview"
}

async function bootstrap() {
  const appRoot = document.getElementById("app")
  if (!appRoot) return

  let activeTab: AppTab = validTabFromHash()
  let state: DashboardStateSnapshot | null = null
  let usageDays = 30
  let connMode: "ws" | "sse" | "reconnecting" = "reconnecting"
  let mobileMenuOpen = false

  const logs: DashboardActivityItem[] = []
  const pausedBuffer: DashboardActivityItem[] = []
  const seenLogIds = new Set<string>()

  const accountFilter: AccountsFilterState = { search: "", provider: "all", status: "all" }
  const integrationsFilter: IntegrationsFilterState = { search: "", mode: "all" }
  const modelsFilter: ModelsFilterState = {
    search: "",
    providerID: "all",
    status: "all",
    includeDisconnected: false,
    probing: false,
    extendedCatalog: null,
  }
  const logsFilter: LogsFilterState = {
    search: "",
    integrationID: "all",
    accountKey: "all",
    status: "all",
    windowMs: 0,
    paused: false,
    autoScroll: true,
  }

  const sidebar = h("aside", { className: "sidebar" })
  const sidebarBackdrop = h("div", {
    className: "sidebar-backdrop",
    onClick: () => setMobileMenu(false),
  })
  const mainArea = h("div", { className: "main-area" })
  const topbar = h("header", { className: "topbar" })
  const content = h("main", { className: "content" })
  const toastStack = h("div", { className: "toast-stack" })

  const layout = h("div", { className: "layout" }, sidebarBackdrop, sidebar, mainArea)
  mainArea.append(topbar, content)
  clearAndAppend(appRoot, layout, toastStack)

  const setMobileMenu = (open: boolean) => {
    mobileMenuOpen = open
    sidebar.classList.toggle("is-open", open)
    sidebarBackdrop.classList.toggle("is-open", open)
  }

  const notify = (kind: "ok" | "error", text: string) => {
    const toast = h(
      "div",
      { className: `toast ${kind === "ok" ? "toast-ok" : "toast-error"}` },
      icon(kind === "ok" ? "check" : "alert", 14),
      h("span", null, text),
    )
    toastStack.appendChild(toast)
    window.setTimeout(() => toast.remove(), 4_500)
  }

  const appendLogEntry = (entry: DashboardActivityItem) => {
    if (seenLogIds.has(entry.id)) return
    seenLogIds.add(entry.id)
    if (seenLogIds.size > 1_200) {
      const oldest = seenLogIds.values().next().value
      if (oldest) seenLogIds.delete(oldest)
    }
    const target = logsFilter.paused ? pausedBuffer : logs
    target.push(entry)
    if (target.length > 500) target.splice(0, target.length - 500)
  }

  const refresh = async () => {
    state = await dashboardApi.getState(usageDays)
    renderActiveView()
  }

  const actions: AppViewActions = {
    openTab: (tab) => {
      activeTab = tab
      if (window.location.hash !== `#${tab}`) window.location.hash = `#${tab}`
      setMobileMenu(false)
      renderActiveView()
    },
    refresh,
    refreshUsage: async (days) => {
      usageDays = days
      await refresh()
    },
    notify,
    clearVisibleLogs: () => {
      logs.length = 0
      pausedBuffer.length = 0
      seenLogIds.clear()
      logsController.refresh()
    },
    exportLogs: (format) => {
      const data =
        format === "json"
          ? JSON.stringify(logs, null, 2)
          : [
              "timestamp,kind,integrationID,account,modelID,outcome,durationMs,inputTokens,outputTokens,message",
              ...logs.map((l) =>
                [
                  new Date(l.timestamp).toISOString(),
                  l.kind,
                  l.integrationID ?? "",
                  l.maskedAccountID ?? "",
                  l.modelID ?? "",
                  l.outcome ?? "",
                  l.durationMs ?? "",
                  l.inputTokens ?? "",
                  l.outputTokens ?? "",
                  JSON.stringify(l.message ?? l.reason ?? ""),
                ].join(","),
              ),
            ].join("\n")
      const blob = new Blob([data], { type: format === "json" ? "application/json" : "text/csv" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `sanscode-logs-${Date.now()}.${format}`
      a.click()
      URL.revokeObjectURL(url)
    },
    togglePauseLogs: () => {
      logsFilter.paused = !logsFilter.paused
      if (!logsFilter.paused && pausedBuffer.length > 0) {
        logs.push(...pausedBuffer)
        pausedBuffer.length = 0
        if (logs.length > 500) logs.splice(0, logs.length - 500)
      }
      logsController.refresh()
    },
  }

  const logsController = createLogsViewController(() => state, () => logs, logsFilter, actions)

  const renderSidebarAndTopbar = () => {
    const versionText = state ? `v${state.server.version}` : "connecting"
    const badgeCount = (id: AppTab): string | null => {
      if (!state) return null
      if (id === "accounts") return String(state.overview.totalAccounts)
      if (id === "pool") return state.overview.inFlightRequests > 0 ? `${state.overview.inFlightRequests} active` : null
      if (id === "models") return String(state.models.counts.active + state.models.counts.ready)
      if (id === "logs") return logs.length > 0 ? String(logs.length) : null
      return null
    }

    clearAndAppend(
      sidebar,
      h(
        "div",
        { className: "brand" },
        h(
          "div",
          { className: "brand-mark" },
          h("span", { className: "brand-glyph" }, icon("logo", 16)),
          h("span", { className: "brand-name" }, "SansCode"),
        ),
        h("span", { className: "version-pill" }, versionText),
      ),
      h(
        "nav",
        { className: "nav", "aria-label": "Dashboard sections" },
        ...NAV_ITEMS.map((item) => {
          const badge = badgeCount(item.id)
          return h(
            "button",
            {
              className: `nav-item${activeTab === item.id ? " active" : ""}`,
              onClick: () => actions.openTab(item.id),
            },
            h("span", { className: "nav-label-group" }, icon(item.iconName, 15), h("span", null, item.label)),
            badge ? h("span", { className: "nav-badge" }, badge) : null,
          )
        }),
      ),
      h(
        "div",
        { className: "sidebar-footer" },
        h(
          "div",
          { className: "row-between" },
          h("span", null, "Host Bind"),
          h("span", { className: "mono strong-text" }, "127.0.0.1"),
        ),
        h(
          "div",
          { className: "row-between" },
          h("span", null, "Live Sync"),
          connMode === "ws"
            ? statusBadge("connected", "WS Live")
            : connMode === "sse"
              ? statusBadge("busy", "SSE Stream")
              : statusBadge("cooldown", "Reconnecting"),
        ),
        h(
          "div",
          { className: "row-between" },
          h("span", null, "Last Update"),
          h("span", { className: "mono" }, state ? fmtRelativeTime(state.timestamp) : "-"),
        ),
      ),
    )

    const currentItem = NAV_ITEMS.find((i) => i.id === activeTab)!
    clearAndAppend(
      topbar,
      h(
        "div",
        { className: "topbar-left" },
        h(
          "button",
          {
            className: "btn btn-icon mobile-menu-btn",
            "aria-label": "Toggle navigation menu",
            onClick: () => setMobileMenu(!mobileMenuOpen),
          },
          icon("menu", 16),
        ),
        h("span", { className: "topbar-icon" }, icon(currentItem.iconName, 16)),
        h("h1", { className: "topbar-title" }, currentItem.label),
      ),
      h(
        "div",
        { className: "toolbar-group" },
        state?.server.publicMode
          ? statusBadge("cooldown", "PUBLIC / ANONYMOUS")
          : h("span", { className: "pill-tag mono desktop-only" }, state ? `${state.overview.readyAccounts}/${state.overview.totalAccounts} ready` : "..."),
        h(
          "button",
          {
            className: "btn btn-sm",
            onClick: () =>
              void refresh().catch((err) => notify("error", err instanceof Error ? err.message : "Refresh failed")),
          },
          icon("refresh", 13),
          h("span", { className: "desktop-only" }, "Refresh"),
        ),
        state && !state.server.publicMode
          ? h(
              "button",
              {
                className: "btn btn-primary btn-sm",
                onClick: () =>
                  openConnectAccountModal({
                    integrations: state!.integrations,
                    publicMode: state!.server.publicMode,
                    onConnected: refresh,
                    onNotify: notify,
                  }),
              },
              icon("plus", 13),
              h("span", { className: "desktop-only" }, "Connect Account"),
            )
          : null,
      ),
    )
  }

  const renderActiveView = () => {
    renderSidebarAndTopbar()
    if (!state) return
    if (activeTab === "overview") clearAndAppend(content, renderOverviewView(state, logs, actions))
    else if (activeTab === "accounts") clearAndAppend(content, renderAccountsView(state, actions, accountFilter))
    else if (activeTab === "integrations") clearAndAppend(content, renderIntegrationsView(state, actions, integrationsFilter))
    else if (activeTab === "pool") clearAndAppend(content, renderPoolView(state, logs, actions))
    else if (activeTab === "models") clearAndAppend(content, renderModelsView(state, actions, modelsFilter))
    else if (activeTab === "logs") {
      logsController.refresh()
      clearAndAppend(content, logsController.element)
    } else if (activeTab === "usage") clearAndAppend(content, renderUsageView(state, usageDays, actions))
    else if (activeTab === "settings") clearAndAppend(content, renderSettingsView(state, actions))
  }

  window.addEventListener("hashchange", () => {
    activeTab = validTabFromHash()
    setMobileMenu(false)
    renderActiveView()
  })

  const connectRealtimeStreams = () => {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    const wsUrl = `${proto}//${window.location.host}/ws`
    let fallbackTimer: number | undefined

    const startSse = () => {
      if (connMode === "sse") return
      connMode = "sse"
      renderSidebarAndTopbar()
      const es = new EventSource("/api/dashboard/events")
      es.addEventListener("snapshot", (ev) => {
        try {
          const msg = JSON.parse((ev as MessageEvent).data) as { data: DashboardStateSnapshot }
          state = msg.data
          renderActiveView()
        } catch {}
      })
      es.addEventListener("activity", (ev) => {
        try {
          const msg = JSON.parse((ev as MessageEvent).data) as { entry: DashboardActivityItem }
          appendLogEntry(msg.entry)
          if (activeTab === "logs") logsController.refresh()
          else if (activeTab === "overview" || activeTab === "pool") renderActiveView()
        } catch {}
      })
      es.onerror = () => {
        es.close()
        connMode = "reconnecting"
        renderSidebarAndTopbar()
        window.setTimeout(connectRealtimeStreams, 2_500)
      }
    }

    try {
      const ws = new WebSocket(wsUrl)
      fallbackTimer = window.setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          ws.close()
          startSse()
        }
      }, 2_500)
      ws.onopen = () => {
        if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer)
        connMode = "ws"
        renderSidebarAndTopbar()
      }
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as
            | { type: "snapshot"; data: DashboardStateSnapshot }
            | { type: "activity"; entry: DashboardActivityItem }
          if (msg.type === "snapshot") {
            state = msg.data
            renderActiveView()
          } else if (msg.type === "activity") {
            appendLogEntry(msg.entry)
            if (activeTab === "logs") logsController.refresh()
            else if (activeTab === "overview" || activeTab === "pool") renderActiveView()
          }
        } catch {}
      }
      ws.onerror = () => {
        ws.close()
      }
      ws.onclose = () => {
        if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer)
        if (connMode === "ws") {
          connMode = "reconnecting"
          renderSidebarAndTopbar()
          window.setTimeout(connectRealtimeStreams, 2_000)
        } else if (connMode === "reconnecting") {
          startSse()
        }
      }
    } catch {
      startSse()
    }
  }

  try {
    const hs = await dashboardApi.handshake()
    setCsrfToken(hs.csrfToken)
    const [initialState, initialLogs] = await Promise.all([
      dashboardApi.getState(usageDays),
      dashboardApi.getLogs(300),
    ])
    state = initialState
    for (const entry of initialLogs.data) appendLogEntry(entry)

    const params = new URLSearchParams(window.location.search)
    const oauthOutcome = params.get("oauth")
    const oauthProvider = params.get("provider")
    if (oauthOutcome) {
      if (oauthOutcome === "complete") {
        notify("ok", `OAuth sign-in finished${oauthProvider ? ` for ${oauthProvider}` : ""}. Accounts synchronized.`)
      } else {
        notify("error", `OAuth sign-in did not complete${oauthProvider ? ` for ${oauthProvider}` : ""}.`)
      }
      const cleanUrl = `${window.location.pathname}${window.location.hash || "#accounts"}`
      window.history.replaceState(null, "", cleanUrl)
    }

    renderActiveView()
    connectRealtimeStreams()
  } catch (err) {
    notify("error", err instanceof Error ? err.message : "Failed to initialize Control Center")
  }

  window.setInterval(() => {
    const now = Date.now()
    document.querySelectorAll<HTMLElement>("[data-cooldown-until]").forEach((el) => {
      const until = Number(el.dataset.cooldownUntil)
      const suffix = el.dataset.cooldownSuffix ?? ""
      if (!Number.isFinite(until) || until <= now) {
        el.textContent = "expired"
      } else {
        el.textContent = `${fmtDuration(until - now)}${suffix}`
      }
    })
  }, 1_000)
}

void bootstrap()
