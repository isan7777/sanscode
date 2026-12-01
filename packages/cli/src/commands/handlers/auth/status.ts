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
import { location, request } from "./shared"

export default Runtime.handler(
  Commands.commands.auth.commands.status,
  Effect.fn("cli.auth.status")(function* (input) {
    const global = yield* Global.Service
    const server = yield* ServerConnection.resolve()
    const client = OpenCode.make({
      baseUrl: server.endpoint.url,
      headers: Service.headers(server.endpoint),
    })
    yield* waitForPlugins(client, location.directory)

    const [info, creds, integrations, providers, publicCfg] = yield* Effect.all([
      request((signal) => client.server.info({ signal })),
      request((signal) => client.credential.list({ signal })),
      request((signal) => client.integration.list({ location }, { signal })),
      request((signal) => client.provider.list({ location }, { signal })),
      PublicConfig.readRedacted(global.config),
    ])

    const publicMode = Boolean(info.capabilities?.publicMode ?? server.public ?? PublicMode.isEnvEnabled())
    const accounts = creds.map((entry) => ({
      id: entry.id,
      integrationID: entry.integrationID,
      label: entry.label,
      active: entry.active,
      type: entry.value.type,
    }))
    const publicProviders = Object.entries(publicCfg.config.providers ?? {}).map(([id, spec]) => ({
      id,
      name: spec.name ?? id,
      baseURL: spec.baseURL,
      enabled: spec.enabled !== false,
      keyConfigured: Boolean(publicCfg.keyConfigured[id]),
    }))

    const payload = {
      mode: publicMode ? "public" : "account",
      publicMode,
      standalone: Boolean(server.standalone),
      serverUrl: server.endpoint.url,
      accounts,
      connectedIntegrations: integrations.data.filter((item) => item.connections.length > 0).map((item) => item.id),
      availableProviders: providers.data.map((item) => ({
        id: item.id,
        name: item.name,
        activation: item.activation,
        integrationID: item.integrationID ?? null,
      })),
      publicConfigFile: publicCfg.configFile,
      publicKeysFile: publicCfg.keysFile,
      publicProviders,
    }

    if (input.json) {
      process.stdout.write(JSON.stringify(payload, null, 2) + EOL)
      return
    }

    const lines = [
      `SansCode Auth Status`,
      `  Mode              : ${publicMode ? "PUBLIC / ANONYMOUS (isolated)" : "ACCOUNT"}`,
      `  Server            : ${server.endpoint.url} (${server.standalone ? "standalone" : "background service"})`,
      `  Account Pool      : ${publicMode ? "isolated (0 loaded; saved DB accounts & env credentials untouched)" : `${accounts.length} credential(s)`}`,
      `  Providers Ready   : ${providers.data.length}`,
      `  Public Config     : ${publicCfg.configFile}`,
      `  Public Keys Store : ${publicCfg.keysFile}`,
      `  Public Backends   : ${publicProviders.length} configured (${publicProviders.filter((p) => p.enabled).length} enabled)`,
    ]

    if (!publicMode && accounts.length > 0) {
      lines.push("", "Active Runtime Accounts:")
      for (const account of accounts) {
        lines.push(
          `  ${account.active ? "*" : "-"} ${account.integrationID}  label=${account.label}  type=${account.type}  id=${account.id}`,
        )
      }
    } else if (!publicMode) {
      lines.push("", "Active Runtime Accounts: none connected.")
    }

    if (publicProviders.length > 0) {
      lines.push("", "Independent Public Backends:")
      for (const p of publicProviders) {
        const keyLabel = p.keyConfigured ? "local-key(0600)" : "anonymous"
        lines.push(`  ${p.enabled ? "+" : "-"} ${p.id}  auth=${keyLabel}  url=${p.baseURL}`)
      }
    }

    process.stdout.write(lines.join(EOL) + EOL)
  }),
)
