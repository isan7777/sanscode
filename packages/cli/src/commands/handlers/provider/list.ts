import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { PublicConfig } from "@opencode/util/public-config"
import { PublicMode } from "@opencode/util/public-mode"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { waitForPlugins } from "../../../services/plugin-startup"
import { ServerConnection } from "../../../services/server-connection"
import { location, request } from "../auth/shared"

function renderTable(headers: readonly string[], rows: ReadonlyArray<readonly string[]>) {
  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => (row[col] ?? "").length)),
  )
  const formatRow = (row: readonly string[]) => row.map((cell, col) => cell.padEnd(widths[col]!)).join("  ")
  const divider = widths.map((w) => "-".repeat(w)).join("  ")
  return [formatRow(headers), divider, ...rows.map(formatRow)]
}

export default Runtime.handler(
  Commands.commands.provider.commands.list,
  Effect.fn("cli.provider.list")(function* (input) {
    const global = yield* Global.Service
    const server = yield* ServerConnection.resolve()
    const client = OpenCode.make({
      baseUrl: server.endpoint.url,
      headers: Service.headers(server.endpoint),
    })
    yield* waitForPlugins(client, location.directory)

    const [info, providerRes, modelRes, credRes, integrationRes, publicCfg] = yield* Effect.all([
      request((signal) => client.server.info({ signal })),
      request((signal) => client.provider.list({ location }, { signal })),
      request((signal) => client.model.list({ location }, { signal })),
      request((signal) => client.credential.list({ signal })),
      request((signal) => client.integration.list({ location }, { signal })),
      PublicConfig.readRedacted(global.config),
    ])

    const publicMode = Boolean(info.capabilities?.publicMode ?? server.public ?? PublicMode.isEnvEnabled())
    const modelsByProvider = new Map<string, number>()
    for (const model of modelRes.data) {
      modelsByProvider.set(model.providerID, (modelsByProvider.get(model.providerID) ?? 0) + 1)
    }

    const activeCredByIntegration = new Map(
      credRes.filter((item) => item.active).map((item) => [item.integrationID, item]),
    )
    const integrationByID = new Map(integrationRes.data.map((item) => [item.id, item]))
    const publicProviders = publicCfg.config.providers ?? {}

    type Row = {
      readonly id: string
      readonly name: string
      readonly status: "ready" | "disabled" | "unconfigured"
      readonly authMode: string
      readonly baseURL: string
      readonly models: number
      readonly source: "public-config" | "builtin"
    }

    const seen = new Set<string>()
    const rows: Row[] = []

    for (const provider of providerRes.data) {
      seen.add(provider.id)
      const publicSpec = publicProviders[provider.id]
      const baseURL = typeof provider.settings?.baseURL === "string" ? provider.settings.baseURL : "-"
      const count = modelsByProvider.get(provider.id) ?? 0

      let authMode = "none"
      if (publicSpec) {
        authMode = publicCfg.keyConfigured[provider.id] ? "local-key(0600)" : "public-anonymous"
      } else if (provider.id === "opencode") {
        const cred = activeCredByIntegration.get(provider.integrationID ?? provider.id)
        if (cred) authMode = cred.value.type
        else if (provider.settings?.apiKey === "public") authMode = "public-anonymous"
        else authMode = "api-key"
      } else if (provider.integrationID) {
        const cred = activeCredByIntegration.get(provider.integrationID)
        const integration = integrationByID.get(provider.integrationID)
        const envConn = integration?.connections.find((conn) => conn.type === "env")
        if (cred) authMode = cred.value.type
        else if (envConn) authMode = `env(${envConn.name})`
        else if (typeof provider.settings?.apiKey === "string" && provider.settings.apiKey.length > 0) authMode = "config-key"
      } else if (provider.id === "ollama" || provider.id === "lmstudio" || provider.id === "vllm") {
        authMode = "local-anonymous"
      }

      rows.push({
        id: provider.id,
        name: provider.name,
        status: provider.activation === "disabled" ? "disabled" : "ready",
        authMode,
        baseURL,
        models: count,
        source: publicSpec ? "public-config" : "builtin",
      })
    }

    if (input.all) {
      for (const [id, spec] of Object.entries(publicProviders)) {
        if (seen.has(id)) continue
        seen.add(id)
        rows.push({
          id,
          name: spec.name ?? id,
          status: spec.enabled === false ? "disabled" : "unconfigured",
          authMode: publicCfg.keyConfigured[id] ? "local-key(0600)" : "public-anonymous",
          baseURL: spec.baseURL,
          models: Object.keys(spec.models ?? {}).length,
          source: "public-config",
        })
      }

      for (const integration of integrationRes.data) {
        if (seen.has(integration.id)) continue
        seen.add(integration.id)
        const methods = integration.methods.map((method) => method.type).join(",") || "-"
        rows.push({
          id: integration.id,
          name: integration.name,
          status: "unconfigured",
          authMode: publicMode ? `blocked(${methods})` : methods,
          baseURL: "-",
          models: modelsByProvider.get(integration.id) ?? 0,
          source: "builtin",
        })
      }
    }

    rows.sort((a, b) => a.id.localeCompare(b.id))

    if (input.json) {
      process.stdout.write(
        JSON.stringify(
          {
            mode: publicMode ? "public" : "account",
            providers: rows,
          },
          null,
          2,
        ) + EOL,
      )
      return
    }

    const header = `Mode: ${publicMode ? "PUBLIC / ANONYMOUS (isolated)" : "ACCOUNT"}`
    if (rows.length === 0) {
      process.stdout.write(
        `${header}${EOL}No active providers found. Configure an independent public backend with \`sanscode config provider set <id> --url <url> --model <model>\` or pass \`--all\`.${EOL}`,
      )
      return
    }

    const table = renderTable(
      ["ID", "Name", "Status", "Auth Mode", "Models", "Endpoint"],
      rows.map((row) => [row.id, row.name, row.status, row.authMode, String(row.models), row.baseURL]),
    )
    process.stdout.write([header, "", ...table].join(EOL) + EOL)
  }),
)
