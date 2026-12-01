import { icon, type IconName } from "./icons"

export type Child = Node | string | number | null | undefined | false

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown> | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null) continue
      if (key === "className") {
        el.className = String(val)
      } else if (key === "style" && typeof val === "string") {
        el.setAttribute("style", val)
      } else if (key.startsWith("on") && typeof val === "function") {
        el.addEventListener(key.slice(2).toLowerCase(), val as EventListener)
      } else if (key === "disabled" || key === "checked" || key === "selected" || key === "hidden") {
        if (Boolean(val)) {
          el.setAttribute(key, "")
          ;(el as unknown as Record<string, unknown>)[key] = Boolean(val)
        } else {
          ;(el as unknown as Record<string, unknown>)[key] = false
        }
      } else if (key === "value" && ("value" in el || tag === "input" || tag === "select" || tag === "textarea")) {
        ;(el as unknown as Record<string, unknown>).value = String(val)
      } else {
        el.setAttribute(key, String(val))
      }
    }
  }
  appendChildren(el, children)
  return el
}

export function appendChildren(parent: HTMLElement, children: Child[]) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    if (child instanceof Node) {
      parent.appendChild(child)
    } else {
      parent.appendChild(document.createTextNode(String(child)))
    }
  }
}

export function clearAndAppend(parent: HTMLElement, ...children: Child[]) {
  parent.replaceChildren()
  appendChildren(parent, children)
}

export function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "0"
  return Math.round(n).toLocaleString("en-US")
}

export function fmtTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return "0"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return "0s"
  if (ms < 1_000) return `${Math.round(ms)}ms`
  const sec = Math.ceil(ms / 1_000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return rem > 0 ? `${min}m ${rem}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
}

export function fmtRelativeTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return "never"
  const diff = Date.now() - ts
  if (diff < 1_500) return "just now"
  if (diff < 60_000) return `${Math.floor(diff / 1_000)}s ago`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return new Date(ts).toLocaleDateString()
}

export function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" })
}

export function badgeClass(status: string): string {
  if (
    status === "active" ||
    status === "ready" ||
    status === "connected" ||
    status === "request_succeeded" ||
    status === "cooldown_cleared"
  ) {
    return "badge-green"
  }
  if (status === "busy" || status === "model_ready" || status === "rotation" || status === "request_acquired") {
    return "badge-cyan"
  }
  if (status === "cooldown" || status === "rate_limited" || status === "rate_limit" || status === "cooldown_started" || status === "retry") {
    return "badge-amber"
  }
  if (status === "auth_error" || status === "needs_auth" || status === "deprecated" || status === "unavailable" || status === "request_failed") {
    return "badge-red"
  }
  if (status === "quota_exceeded" || status === "account_updated" || status === "strategy_changed" || status === "small") {
    return "badge-purple"
  }
  return "badge-muted"
}

export function statusBadge(status: string, label?: string): HTMLElement {
  const cls = badgeClass(status)
  const pulse = status === "busy" ? " dot-pulse" : ""
  return h(
    "span",
    { className: `badge ${cls}` },
    h("span", { className: `dot${pulse}` }),
    label ?? status,
  )
}

export function cooldownSpan(input: {
  readonly cooldownUntil: number | null
  readonly cooldownRemainingMs: number
  readonly rateLimitResetAt: number | null
}): HTMLElement {
  const now = Date.now()
  if (input.cooldownRemainingMs <= 0 && (!input.rateLimitResetAt || input.rateLimitResetAt <= now)) {
    return h("span", { className: "muted-text mono" }, "-")
  }
  const target = input.cooldownUntil ?? (input.cooldownRemainingMs > 0 ? now + input.cooldownRemainingMs : input.rateLimitResetAt!)
  const remaining = Math.max(0, target - now)
  return h(
    "span",
    {
      className: "badge badge-amber",
      "data-cooldown-until": String(target),
      "data-cooldown-suffix": "",
    },
    fmtDuration(remaining),
  )
}

export function kpiCard(
  label: string,
  value: string,
  sub: string,
  tone?: "accent" | "green" | "amber" | "red" | "purple",
  iconName?: IconName,
): HTMLElement {
  const toneClass = tone ? ` kpi-tone-${tone}` : ""
  return h(
    "div",
    { className: `kpi-card${toneClass}` },
    h(
      "div",
      { className: "kpi-top" },
      h("span", { className: "kpi-label" }, label),
      iconName ? h("span", { className: "kpi-icon" }, icon(iconName, 14)) : null,
    ),
    h("div", { className: "kpi-value" }, value),
    h("div", { className: "kpi-sub" }, sub),
  )
}

export function emptyState(title: string, detail: string, iconName: IconName = "activity", action?: HTMLElement | null): HTMLElement {
  return h(
    "div",
    { className: "empty-state" },
    h("div", { className: "empty-icon" }, icon(iconName, 18)),
    h("div", { className: "empty-title" }, title),
    h("div", { className: "empty-detail" }, detail),
    action ? h("div", { className: "empty-action" }, action) : null,
  )
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const textarea = document.createElement("textarea")
      textarea.value = text
      textarea.style.position = "fixed"
      textarea.style.opacity = "0"
      document.body.appendChild(textarea)
      textarea.select()
      const ok = document.execCommand("copy")
      textarea.remove()
      return ok
    } catch {
      return false
    }
  }
}
