import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { PublicConfig } from "@opencode/util/public-config"
import { PublicMode } from "@opencode/util/public-mode"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { EOL } from "node:os"
import { waitForPlugins } from "../../../services/plugin-startup"
import { ServerConnection } from "../../../services/server-connection"
import { location, request } from "../auth/shared"
import { redactConfig } from "../debug/redact"

export function parseHeaderFlags(values: readonly string[]) {
  const result: Record<string, string> = {}
  for (const item of values) {
    const idx = item.indexOf(":")
    if (idx < 1) {
      throw new Error(`Invalid header "${item}". Expected "Name: Value".`)
    }
    const name = item.slice(0, idx).trim()
    const value = item.slice(idx + 1).trim()
    if (!name) throw new Error(`Invalid header "${item}". Header name cannot be empty.`)
    result[name] = value
  }
  return Object.keys(result).length > 0 ? result : undefined
}

export function parseModelFlags(values: readonly string[]) {
  if (values.length === 0) return undefined
  const models: Record<string, PublicConfig.ModelSpec> = {}
  for (const id of values) {
    const trimmed = id.trim()
    if (!trimmed) continue
    models[trimmed] = { name: trimmed }
  }
  return Object.keys(models).length > 0 ? models : undefined
}

export const showConfig = Effect.fn("cli.config.show")(function* (input: { readonly json: boolean }) {
  const global = yield* Global.Service
  const server = yield* ServerConnection.resolve()
  const client = OpenCode.make({
    baseUrl: server.endpoint.url,
    headers: Service.headers(server.endpoint),
  })
  yield* waitForPlugins(client, location.directory)

  const [info, configEntries, publicCfg] = yield* Effect.all([
    request((signal) => client.server.info({ signal })),
    request((signal) => client.config.get({ location }, { signal })),
    PublicConfig.readRedacted(global.config),
  ])

  const publicMode = Boolean(info.capabilities?.publicMode ?? server.public ?? PublicMode.isEnvEnabled())
  const redactedEntries = redactConfig(configEntries)

  const payload = {
    mode: publicMode ? "public" : "account",
    publicMode,
    paths: {
      configDir: global.config,
      publicConfig: publicCfg.configFile,
      publicKeys: publicCfg.keysFile,
    },
    public: {
      defaultModel: publicCfg.config.defaultModel ?? null,
      stripMetadata: publicCfg.config.stripMetadata ?? true,
      stripAttribution: publicCfg.config.stripAttribution ?? true,
      providers: Object.entries(publicCfg.config.providers ?? {}).map(([id, spec]) => ({
        id,
        name: spec.name ?? id,
        package: spec.package ?? "@opencode/ai/providers/openai-compatible",
        baseURL: spec.baseURL,
        enabled: spec.enabled !== false,
        keyConfigured: Boolean(publicCfg.keyConfigured[id]),
        models: Object.keys(spec.models ?? {}),
        headers: spec.headers ?? {},
      })),
    },
    entries: redactedEntries,
  }

  if (input.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + EOL)
    return
  }

  const lines = [
    `SansCode Configuration`,
    `  Mode              : ${publicMode ? "PUBLIC / ANONYMOUS (isolated)" : "ACCOUNT"}`,
    `  Config Directory  : ${global.config}`,
    `  Public Config     : ${publicCfg.configFile}`,
    `  Public Keys Store : ${publicCfg.keysFile}`,
    `  Public Default    : ${publicCfg.config.defaultModel ?? "(auto)"}`,
    `  Strip Metadata    : ${publicCfg.config.stripMetadata ?? true}`,
    `  Strip Attribution : ${publicCfg.config.stripAttribution ?? true}`,
    "",
    `Independent Public Providers (${payload.public.providers.length}):`,
  ]

  if (payload.public.providers.length === 0) {
    lines.push("  none (run `sanscode config provider set <id> --url <baseURL> --model <id>`)")
  } else {
    for (const p of payload.public.providers) {
      lines.push(
        `  ${p.enabled ? "+" : "-"} ${p.id}  url=${p.baseURL}  auth=${p.keyConfigured ? "local-key(0600)" : "anonymous"}  models=${p.models.join(",") || "auto"}`,
      )
    }
  }

  lines.push("", `Loaded Config Sources (${configEntries.length}):`)
  for (const entry of configEntries) {
    if (entry.type === "directory") {
      lines.push(`  [dir] ${entry.path}`)
    } else if ("path" in entry && entry.path) {
      lines.push(`  [file] ${entry.path}`)
    } else {
      lines.push(`  [${entry.type}]`)
    }
  }

  process.stdout.write(lines.join(EOL) + EOL)
})
