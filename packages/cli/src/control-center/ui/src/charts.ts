import type { DashboardAccount, DashboardOverviewSummary } from "../../types"
import { fmtNum, fmtTokens, h } from "./dom"

const SVG_NS = "http://www.w3.org/2000/svg"

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
  text?: string,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v))
    }
  }
  if (text !== undefined) el.textContent = text
  return el
}

export function renderPoolHealthAllocation(overview: DashboardOverviewSummary): HTMLElement {
  const total = Math.max(0, overview.totalAccounts)
  if (total === 0) {
    return h("div", { className: "card-subtitle" }, "No accounts registered in pool.")
  }
  const segments = [
    { label: "Ready", count: overview.readyAccounts, color: "var(--green)" },
    { label: "Busy", count: overview.busyAccounts, color: "var(--cyan)" },
    { label: "Cooldown", count: overview.cooldownAccounts, color: "var(--amber)" },
    { label: "Error", count: overview.errorAccounts, color: "var(--red)" },
    { label: "Disabled", count: overview.disabledAccounts, color: "var(--text-faint)" },
  ]
  const bar = h(
    "div",
    { className: "segmented-bar", role: "img", "aria-label": "Account pool health distribution" },
    ...segments
      .filter((s) => s.count > 0)
      .map((s) =>
        h("div", {
          className: "segmented-bar-slice",
          style: `width:${(s.count / total) * 100}%;background:${s.color}`,
          title: `${s.label}: ${s.count}/${total}`,
        }),
      ),
  )
  const legend = h(
    "div",
    { className: "legend-row" },
    ...segments.map((s) =>
      h(
        "div",
        { className: "legend-item" },
        h("span", { className: "legend-swatch", style: `background:${s.color}` }),
        h("span", { className: "legend-label" }, s.label),
        h("span", { className: "legend-val mono" }, fmtNum(s.count)),
      ),
    ),
  )
  return h("div", { className: "stack-sm" }, bar, legend)
}

export function renderRequestDistributionChart(accounts: ReadonlyArray<DashboardAccount>): HTMLElement {
  if (accounts.length === 0) {
    return h("div", { className: "card-subtitle" }, "No connected accounts to visualize yet.")
  }
  const totalReqs = Math.max(
    1,
    accounts.reduce((sum, a) => sum + a.totalRequests, 0),
  )
  const container = h("div", { className: "chart-rows" })
  for (const acc of accounts) {
    const sharePct = Math.round((acc.totalRequests / totalReqs) * 100)
    const okPct = acc.totalRequests > 0 ? Math.round((acc.successfulRequests / acc.totalRequests) * 100) : 0
    const okW = (acc.successfulRequests / totalReqs) * 100
    const errW = (acc.failedRequests / totalReqs) * 100
    container.appendChild(
      h(
        "div",
        { className: "chart-row" },
        h(
          "div",
          { className: "chart-row-head" },
          h(
            "div",
            { className: "chart-row-name" },
            h("span", { className: "strong-text" }, acc.label),
            h("span", { className: "pill-tag mono" }, acc.providerName),
            h("span", { className: "muted-text mono" }, acc.maskedAccountID),
          ),
          h(
            "span",
            { className: "mono chart-row-metric" },
            `${fmtNum(acc.totalRequests)} req`,
            h("span", { className: "muted-text" }, ` · ${sharePct}% · ${okPct}% ok`),
          ),
        ),
        h(
          "div",
          { className: "progress-track progress-segmented" },
          okW > 0
            ? h("div", {
                className: "progress-seg",
                style: `width:${okW}%;background:var(--green)`,
                title: `Succeeded: ${acc.successfulRequests}`,
              })
            : null,
          errW > 0
            ? h("div", {
                className: "progress-seg",
                style: `width:${errW}%;background:var(--red)`,
                title: `Failed: ${acc.failedRequests}`,
              })
            : null,
        ),
      ),
    )
  }
  return container
}

export function renderTokenUsageChart(accounts: ReadonlyArray<DashboardAccount>): HTMLElement {
  if (accounts.length === 0) {
    return h("div", { className: "card-subtitle" }, "No token telemetry yet.")
  }
  const maxTokens = Math.max(1, ...accounts.map((a) => a.totalInputTokens + a.totalOutputTokens))
  const container = h("div", { className: "chart-rows" })
  for (const acc of accounts) {
    const sum = acc.totalInputTokens + acc.totalOutputTokens
    const inW = (acc.totalInputTokens / maxTokens) * 100
    const outW = (acc.totalOutputTokens / maxTokens) * 100
    container.appendChild(
      h(
        "div",
        { className: "chart-row" },
        h(
          "div",
          { className: "chart-row-head" },
          h(
            "div",
            { className: "chart-row-name" },
            h("span", { className: "strong-text" }, acc.label),
            h("span", { className: "pill-tag mono" }, acc.providerName),
          ),
          h(
            "span",
            { className: "mono chart-row-metric" },
            fmtTokens(sum),
            h("span", { className: "muted-text" }, ` (${fmtTokens(acc.totalInputTokens)} in / ${fmtTokens(acc.totalOutputTokens)} out)`),
          ),
        ),
        h(
          "div",
          { className: "progress-track progress-segmented" },
          inW > 0
            ? h("div", {
                className: "progress-seg",
                style: `width:${inW}%;background:var(--accent)`,
                title: `Input tokens: ${fmtNum(acc.totalInputTokens)}`,
              })
            : null,
          outW > 0
            ? h("div", {
                className: "progress-seg",
                style: `width:${outW}%;background:var(--purple)`,
                title: `Output tokens: ${fmtNum(acc.totalOutputTokens)}`,
              })
            : null,
        ),
      ),
    )
  }
  return container
}

export function renderDailyActivitySvg(activity: ReadonlyArray<{ date: string; steps: number }>): HTMLElement {
  const recent = activity.slice(-28)
  if (recent.length === 0) {
    return h("div", { className: "card-subtitle" }, "No recorded session steps in this time window.")
  }
  const width = 720
  const height = 168
  const padX = 10
  const padTop = 14
  const padBottom = 16
  const plotHeight = height - padTop - padBottom
  const maxSteps = Math.max(1, ...recent.map((d) => d.steps))
  const slot = (width - padX * 2) / recent.length
  const barW = Math.max(7, Math.min(20, slot - 4))
  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    style: "width:100%;height:168px;display:block;overflow:visible",
  })

  for (const frac of [0, 0.5, 1]) {
    const y = padTop + plotHeight * (1 - frac)
    svg.appendChild(
      svgEl("line", {
        x1: padX,
        x2: width - padX,
        y1: y.toFixed(1),
        y2: y.toFixed(1),
        stroke: "rgba(255,255,255,0.06)",
        "stroke-width": 1,
        "stroke-dasharray": frac === 0 ? "none" : "3 3",
      }),
    )
  }

  recent.forEach((day, idx) => {
    const hVal = day.steps > 0 ? Math.max(4, (plotHeight * day.steps) / maxSteps) : 2
    const x = padX + idx * slot + (slot - barW) / 2
    const y = padTop + plotHeight - hVal
    const rect = svgEl("rect", {
      x: x.toFixed(1),
      y: y.toFixed(1),
      width: barW.toFixed(1),
      height: hVal.toFixed(1),
      rx: 3,
      fill: day.steps > 0 ? "#38bdf8" : "rgba(255,255,255,0.08)",
      opacity: day.steps > 0 ? 0.92 : 1,
    })
    const title = svgEl("title", undefined, `${day.date}: ${day.steps} step(s)`)
    rect.appendChild(title)
    svg.appendChild(rect)
  })

  return h(
    "div",
    { className: "stack-sm" },
    svg,
    h(
      "div",
      { className: "chart-axis mono muted-text" },
      h("span", null, recent[0]?.date ?? ""),
      h("span", null, `Peak ${fmtNum(maxSteps)} steps/day`),
      h("span", null, recent[recent.length - 1]?.date ?? ""),
    ),
  )
}
