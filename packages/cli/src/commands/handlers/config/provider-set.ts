import { PublicConfig } from "@opencode/util/public-config"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { parseHeaderFlags, parseModelFlags } from "./common"

export default Runtime.handler(
  Commands.commands.config.commands.provider.commands.set,
  Effect.fn("cli.config.provider.set")(function* (input) {
    if (input.enable && input.disable) {
      return yield* Effect.fail(new Error("--enable and --disable cannot be combined"))
    }
    const global = yield* Global.Service
    const headers = yield* Effect.try({
      try: () => parseHeaderFlags(input.header),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    const models = parseModelFlags(input.model)
    const enabled = input.disable ? false : input.enable ? true : undefined

    let snapshot = yield* PublicConfig.upsertProvider(global.config, {
      id: input.id,
      baseURL: input.url,
      name: Option.getOrUndefined(input.name),
      package: Option.getOrUndefined(input.pkg),
      enabled,
      headers,
      models,
    })

    const apiKey = Option.getOrUndefined(input.apiKey)
    if (apiKey !== undefined) {
      snapshot = yield* PublicConfig.setKey(global.config, input.id, apiKey)
    }

    if (input.defaultModel) {
      const firstModel = Object.keys(snapshot.config.providers?.[input.id]?.models ?? {})[0]
      if (!firstModel) {
        return yield* Effect.fail(new Error("--default requires at least one --model"))
      }
      snapshot = yield* PublicConfig.setSettings(global.config, {
        defaultModel: `${input.id}/${firstModel}`,
      })
    }

    if (input.json) {
      process.stdout.write(JSON.stringify(snapshot, null, 2) + EOL)
      return
    }

    process.stdout.write(
      `Saved public provider "${input.id}" -> ${input.url} (auth=${snapshot.keyConfigured[input.id] ? "local-key(0600)" : "anonymous"}) in ${snapshot.configFile}${EOL}`,
    )
  }),
)
