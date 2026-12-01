const SVG_NS = "http://www.w3.org/2000/svg"

export type IconName =
  | "logo"
  | "overview"
  | "accounts"
  | "integrations"
  | "pool"
  | "models"
  | "logs"
  | "usage"
  | "settings"
  | "search"
  | "refresh"
  | "plus"
  | "external"
  | "copy"
  | "check"
  | "x"
  | "alert"
  | "shield"
  | "clock"
  | "key"
  | "activity"
  | "download"
  | "menu"
  | "sliders"
  | "play"
  | "pause"
  | "trash"
  | "sparkles"
  | "server"
  | "arrowRight"
  | "globe"
  | "lock"

function svgNode(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v))
  }
  return el
}

const ICON_PATHS: Record<IconName, ReadonlyArray<readonly [string, Record<string, string | number>]>> = {
  logo: [
    ["rect", { x: 3, y: 3, width: 18, height: 18, rx: 4 }],
    ["path", { d: "M9 9h6v3H9z" }],
    ["path", { d: "M9 15h6" }],
  ],
  overview: [
    ["rect", { x: 3, y: 3, width: 7, height: 7, rx: 1.5 }],
    ["rect", { x: 14, y: 3, width: 7, height: 7, rx: 1.5 }],
    ["rect", { x: 3, y: 14, width: 7, height: 7, rx: 1.5 }],
    ["rect", { x: 14, y: 14, width: 7, height: 7, rx: 1.5 }],
  ],
  accounts: [
    ["circle", { cx: 9, cy: 7, r: 3.5 }],
    ["path", { d: "M2.5 20a6.5 6.5 0 0 1 13 0" }],
    ["path", { d: "M17 11l2 2 3-3" }],
  ],
  integrations: [
    ["path", { d: "M12 2v5" }],
    ["path", { d: "M6 7h12v4a6 6 0 0 1-12 0V7z" }],
    ["path", { d: "M9 17v5" }],
    ["path", { d: "M15 17v5" }],
  ],
  pool: [
    ["path", { d: "M12 3l8 4.5-8 4.5-8-4.5z" }],
    ["path", { d: "M4 12l8 4.5 8-4.5" }],
    ["path", { d: "M4 16.5l8 4.5 8-4.5" }],
  ],
  models: [
    ["path", { d: "M12 2l2.4 5.6L20 10l-5.6 2.4L12 18l-2.4-5.6L4 10l5.6-2.4z" }],
  ],
  logs: [
    ["path", { d: "M4 6h16" }],
    ["path", { d: "M4 12h16" }],
    ["path", { d: "M4 18h10" }],
  ],
  usage: [
    ["path", { d: "M4 19h16" }],
    ["rect", { x: 6, y: 11, width: 3, height: 6, rx: 0.75 }],
    ["rect", { x: 11, y: 7, width: 3, height: 10, rx: 0.75 }],
    ["rect", { x: 16, y: 4, width: 3, height: 13, rx: 0.75 }],
  ],
  settings: [
    ["circle", { cx: 12, cy: 12, r: 3 }],
    ["path", { d: "M12 2v3M12 19v3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M2 12h3M19 12h3M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12" }],
  ],
  search: [
    ["circle", { cx: 11, cy: 11, r: 7 }],
    ["path", { d: "m20 20-3.5-3.5" }],
  ],
  refresh: [
    ["path", { d: "M20 11a8.1 8.1 0 0 0-15.5-2M4 5v4h4" }],
    ["path", { d: "M4 13a8.1 8.1 0 0 0 15.5 2M20 19v-4h-4" }],
  ],
  plus: [
    ["path", { d: "M12 5v14M5 12h14" }],
  ],
  external: [
    ["path", { d: "M14 4h6v6" }],
    ["path", { d: "M10 14L20 4" }],
    ["path", { d: "M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" }],
  ],
  copy: [
    ["rect", { x: 9, y: 9, width: 11, height: 11, rx: 2 }],
    ["path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }],
  ],
  check: [
    ["path", { d: "M5 12.5l4.5 4.5L19 7" }],
  ],
  x: [
    ["path", { d: "M6 6l12 12M18 6L6 18" }],
  ],
  alert: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "M12 8v5" }],
    ["circle", { cx: 12, cy: 16.5, r: 0.5 }],
  ],
  shield: [
    ["path", { d: "M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6z" }],
    ["path", { d: "M9.5 12l2 2 3.5-4" }],
  ],
  clock: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "M12 7v5l3 2" }],
  ],
  key: [
    ["circle", { cx: 7.5, cy: 14.5, r: 3.5 }],
    ["path", { d: "M10.5 11.5L20 2" }],
    ["path", { d: "M17 5l2.5 2.5" }],
    ["path", { d: "M14.5 7.5l2 2" }],
  ],
  activity: [
    ["path", { d: "M3 12h4l3-7 4 14 3-7h4" }],
  ],
  download: [
    ["path", { d: "M12 4v11" }],
    ["path", { d: "M7 11l5 5 5-5" }],
    ["path", { d: "M4 20h16" }],
  ],
  menu: [
    ["path", { d: "M4 7h16" }],
    ["path", { d: "M4 12h16" }],
    ["path", { d: "M4 17h16" }],
  ],
  sliders: [
    ["path", { d: "M4 6h16M4 12h16M4 18h16" }],
    ["circle", { cx: 8, cy: 6, r: 2 }],
    ["circle", { cx: 15, cy: 12, r: 2 }],
    ["circle", { cx: 10, cy: 18, r: 2 }],
  ],
  play: [
    ["polygon", { points: "6,4 20,12 6,20" }],
  ],
  pause: [
    ["rect", { x: 6, y: 4, width: 4, height: 16, rx: 1 }],
    ["rect", { x: 14, y: 4, width: 4, height: 16, rx: 1 }],
  ],
  trash: [
    ["path", { d: "M4 7h16" }],
    ["path", { d: "M9 4h6" }],
    ["path", { d: "M6 7l1 13h10l1-13" }],
  ],
  sparkles: [
    ["path", { d: "M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z" }],
    ["path", { d: "M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" }],
  ],
  server: [
    ["rect", { x: 3, y: 4, width: 18, height: 6, rx: 1.5 }],
    ["rect", { x: 3, y: 14, width: 18, height: 6, rx: 1.5 }],
    ["circle", { cx: 7, cy: 7, r: 0.75 }],
    ["circle", { cx: 7, cy: 17, r: 0.75 }],
  ],
  arrowRight: [
    ["path", { d: "M5 12h14" }],
    ["path", { d: "M13 6l6 6-6 6" }],
  ],
  globe: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "M3 12h18" }],
    ["path", { d: "M12 3a13 13 0 0 1 0 18a13 13 0 0 1 0-18z" }],
  ],
  lock: [
    ["rect", { x: 5, y: 11, width: 14, height: 9, rx: 2 }],
    ["path", { d: "M8 11V7a4 4 0 0 1 8 0v4" }],
  ],
}

/**
 * Renders an inline vector Lucide-style SVG icon compatible with strict CSP (`default-src 'self'`).
 */
export function icon(name: IconName, size = 15, className = "ui-icon"): SVGElement {
  const svg = svgNode("svg", {
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.65,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    class: className,
    "aria-hidden": "true",
  })
  for (const [tag, attrs] of ICON_PATHS[name]) {
    svg.appendChild(svgNode(tag, attrs))
  }
  return svg
}
