import { PublicConfig } from "@opencode/util/public-config"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.config.commands.privacy,
  Effect.fn("cli.config.privacy")(function* (input) {
    if (input.clearDefaultModel && Option.isSome(input.defaultModel)) {
      return yield* Effect.fail(new Error("--default-model and --clear-default-model cannot be combined"))
    }
    const global = yield* Global.Service
    const snapshot = yield* PublicConfig.setSettings(global.config, {
      stripMetadata: Option.getOrUndefined(input.stripMetadata),
      stripAttribution: Option.getOrUndefined(input.stripAttribution),
      defaultModel: input.clearDefaultModel ? null : Option.getOrUndefined(input.defaultModel),
    })

    if (input.json) {
      process.stdout.write(JSON.stringify(snapshot, null, 2) + EOL)
      return
    }

    process.stdout.write(
      [
        `Updated public privacy settings in ${snapshot.configFile}:`,
        `  defaultModel     : ${snapshot.config.defaultModel ?? "(auto)"}`,
        `  stripMetadata    : ${snapshot.config.stripMetadata ?? true}`,
        `  stripAttribution : ${snapshot.config.stripAttribution ?? true}`,
      ].join(EOL) + EOL,
    )
  }),
)
