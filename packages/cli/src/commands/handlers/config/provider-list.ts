import { PublicConfig } from "@opencode/util/public-config"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.config.commands.provider.commands.list,
  Effect.fn("cli.config.provider.list")(function* (input) {
    const global = yield* Global.Service
    const snapshot = yield* PublicConfig.readRedacted(global.config)
    const providers = Object.entries(snapshot.config.providers ?? {}).map(([id, spec]) => ({
      id,
      name: spec.name ?? id,
      package: spec.package ?? "@opencode/ai/providers/openai-compatible",
      baseURL: spec.baseURL,
      enabled: spec.enabled !== false,
      keyConfigured: Boolean(snapshot.keyConfigured[id]),
      models: Object.keys(spec.models ?? {}),
    }))

    if (input.json) {
      process.stdout.write(
        JSON.stringify(
          {
            configFile: snapshot.configFile,
            keysFile: snapshot.keysFile,
            defaultModel: snapshot.config.defaultModel ?? null,
            providers,
          },
          null,
          2,
        ) + EOL,
      )
      return
    }

    if (providers.length === 0) {
      process.stdout.write(
        `No independent public providers configured in ${snapshot.configFile}.${EOL}` +
          `Add one with: sanscode config provider set <id> --url <baseURL> --model <modelID>${EOL}`,
      )
      return
    }

    const lines = providers.map(
      (p) =>
        `${p.id}  enabled=${p.enabled}  auth=${p.keyConfigured ? "local-key(0600)" : "anonymous"}  url=${p.baseURL}  models=${p.models.join(",") || "auto"}`,
    )
    process.stdout.write(lines.join(EOL) + EOL)
  }),
)
