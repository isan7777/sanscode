import { PublicConfig } from "@opencode/util/public-config"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.config.commands.provider.commands.remove,
  Effect.fn("cli.config.provider.remove")(function* (input) {
    const global = yield* Global.Service
    const result = yield* PublicConfig.removeProvider(global.config, input.id, {
      removeKey: !input.keepKey,
    })

    if (input.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + EOL)
      return
    }

    if (!result.removed) {
      process.stdout.write(`Public provider "${input.id}" was not configured.${EOL}`)
      return
    }
    process.stdout.write(`Removed public provider "${input.id}" from ${result.snapshot.configFile}${EOL}`)
  }),
)
