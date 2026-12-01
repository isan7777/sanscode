import { OpenCode, type ModelStatusInfo, type ModelStatusSummary } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { waitForPlugins } from "../../services/plugin-startup"
import { formatDuration } from "./integration/common"

function parseModelTarget(value: string): { readonly providerID: string; readonly modelID: string } {
  const idx = value.indexOf("/")
  if (idx <= 0 || idx === value.length - 1) {
    throw new Error(`Invalid model reference "${value}". Expected <providerID>/<modelID>.`)
  }
  return {
    providerID: value.slice(0, idx),
    modelID: value.slice(idx + 1),
  }
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text.padEnd(width)
}

function renderStatusTable(summary: ModelStatusSummary, models: ReadonlyArray<ModelStatusInfo>): string {
  const headers = ["DEF", "MODEL", "STATUS", "POOL", "LATENCY", "CHECKED", "DETAILS"]
  const now = Date.now()
  const rows = models.map((m) => {
    const defMark = m.isDefault ? "*" : m.isSmallDefault ? "s" : ""
    const statusLabel =
      m.status === "active"
        ? "active (verified)"
        : m.status === "cooldown" && m.cooldownRemainingMs > 0
          ? `cooldown (${formatDuration(m.cooldownRemainingMs)})`
          : m.status
    const poolText = m.totalAccounts > 0 ? `${m.readyAccounts}/${m.totalAccounts}` : m.connected ? "direct" : "-"
    const latencyText = m.lastLatencyMs !== null ? `${Math.round(m.lastLatencyMs)}ms` : "-"
    const checkedText = m.lastCheckedAt
      ? `${formatDuration(Math.max(0, now - m.lastCheckedAt))} ago (${m.lastSource ?? "probe"})`
      : "never"
    const detail = m.lastError ?? m.reason ?? m.name
    const compactDetail = detail.length > 72 ? `${detail.slice(0, 69)}...` : detail
    return [defMark, `${m.providerID}/${m.id}`, statusLabel, poolText, latencyText, checkedText, compactDetail]
  })
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  const lines = [
    `Default model: ${summary.defaultModel ?? "(none)"} | Total: ${summary.counts.total} | Active(verified): ${summary.counts.active} | Ready: ${summary.counts.ready} | Cooldown: ${summary.counts.cooldown} | Deprecated/Unavailable: ${summary.counts.deprecated + summary.counts.unavailable}`,
    headers.map((h, i) => pad(h, widths[i]!)).join("  "),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map((r) => r.map((c, i) => pad(c, widths[i]!)).join("  ")),
  ]
  return lines.join(EOL) + EOL
}

function filterModels(
  models: ReadonlyArray<ModelStatusInfo>,
  opts: {
    readonly single?: { readonly providerID: string; readonly modelID: string }
    readonly activeOnly: boolean
    readonly includeAll: boolean
    readonly showStatus: boolean
  },
): ReadonlyArray<ModelStatusInfo> {
  return models.filter((m) => {
    if (opts.single && (m.providerID !== opts.single.providerID || m.id !== opts.single.modelID)) return false
    if (opts.activeOnly) {
      return m.status === "active" || m.status === "ready"
    }
    if (!opts.includeAll && !opts.showStatus) {
      // Bare `sanscode models` stays synced by hiding deprecated, disabled, disconnected, or provider-unavailable models.
      return m.status !== "deprecated" && m.status !== "unavailable" && m.status !== "disabled" && m.status !== "disconnected"
    }
    return true
  })
}

export default Runtime.handler(Commands.commands.models, (input) =>
  Effect.gen(function* () {
    const server = yield* ServerConnection.resolve()
    const client = OpenCode.make({
      baseUrl: server.endpoint.url,
      headers: Service.headers(server.endpoint),
    })
    const location = { directory: process.cwd() }
    yield* waitForPlugins(client, process.cwd())

    const explicitModel = Option.getOrUndefined(input.model)
    const parsedSingle = explicitModel ? parseModelTarget(explicitModel) : undefined
    const providerFilter = Option.getOrUndefined(input.provider) ?? parsedSingle?.providerID
    const setDefaultArg = Option.getOrUndefined(input.setDefault)

    if (setDefaultArg) {
      const target = parseModelTarget(setDefaultArg)
      const summary = yield* Effect.promise(() =>
        client.model.selectDefault({
          location,
          providerID: Provider.ID.make(target.providerID),
          modelID: Model.ID.make(target.modelID),
        }),
      )
      if (!input.status && !input.probe) {
        if (input.json) {
          process.stdout.write(JSON.stringify(summary.data, null, 2) + EOL)
        } else {
          process.stdout.write(`Default model set to ${summary.data.defaultModel ?? setDefaultArg}` + EOL)
        }
        return
      }
    }

    if (input.probe) {
      const probeRes = yield* Effect.promise(() =>
        client.model.probe({
          location,
          ...(providerFilter ? { providerID: Provider.ID.make(providerFilter) } : {}),
          ...(parsedSingle ? { modelID: Model.ID.make(parsedSingle.modelID) } : {}),
        }),
      )
      const probeData = probeRes.data
      const list = filterModels(probeData.summary.models, {
        single: parsedSingle,
        activeOnly: input.active,
        includeAll: input.all,
        showStatus: true,
      })
      if (input.json) {
        process.stdout.write(JSON.stringify({ ...probeData, summary: { ...probeData.summary, models: list } }, null, 2) + EOL)
        return
      }
      process.stdout.write(
        `Probed ${probeData.probed} model(s): ${probeData.active} active, ${probeData.inactive} inactive` + EOL,
      )
      process.stdout.write(renderStatusTable(probeData.summary, list))
      return
    }

    const res = yield* Effect.promise(() =>
      client.model.status({
        location,
        ...(providerFilter ? { providerID: Provider.ID.make(providerFilter) } : {}),
        includeDisconnected: input.all,
      }),
    )
    const summary = res.data
    const filtered = filterModels(summary.models, {
      single: parsedSingle,
      activeOnly: input.active,
      includeAll: input.all,
      showStatus: input.status,
    })

    if (input.json) {
      process.stdout.write(JSON.stringify({ ...summary, models: filtered }, null, 2) + EOL)
      return
    }

    if (input.status) {
      process.stdout.write(renderStatusTable(summary, filtered))
      return
    }

    const lines = filtered
      .map((model) => `${model.providerID}/${model.id}`)
      .toSorted((a, b) => a.localeCompare(b))
    if (lines.length > 0) process.stdout.write(lines.join(EOL) + EOL)
  }),
)
