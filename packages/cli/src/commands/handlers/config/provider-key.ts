import { PublicConfig } from "@opencode/util/public-config"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { secret } from "../auth/form"

export default Runtime.handler(
  Commands.commands.config.commands.provider.commands.key,
  Effect.fn("cli.config.provider.key")(function* (input) {
    const global = yield* Global.Service
    if (input.remove) {
      const result = yield* PublicConfig.removeKey(global.config, input.id)
      if (input.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + EOL)
        return
      }
      process.stdout.write(
        result.removed
          ? `Removed local API key for "${input.id}" from ${result.snapshot.keysFile}${EOL}`
          : `No local API key stored for "${input.id}".${EOL}`,
      )
      return
    }

    const provided = Option.getOrUndefined(input.apiKey)
    const apiKey =
      provided ?? (yield* secret(`Enter local API key for public provider "${input.id}"`))
    const snapshot = yield* PublicConfig.setKey(global.config, input.id, apiKey)

    if (input.json) {
      process.stdout.write(JSON.stringify(snapshot, null, 2) + EOL)
      return
    }

    process.stdout.write(
      `Saved local API key for "${input.id}" securely in ${snapshot.keysFile} (mode 0600).${EOL}`,
    )
  }),
)
