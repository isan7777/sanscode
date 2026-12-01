import { PublicConfig } from "@opencode/util/public-config"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import fs from "node:fs"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.config.commands.path,
  Effect.fn("cli.config.path")(function* () {
    const global = yield* Global.Service
    const { configFile, keysFile } = PublicConfig.paths(global.config)
    const hasConfig = fs.existsSync(configFile)
    const hasKeys = fs.existsSync(keysFile)
    process.stdout.write(
      [
        `config_dir  ${global.config}`,
        `public_cfg  ${configFile} (${hasConfig ? "exists" : "not created yet"})`,
        `public_keys ${keysFile} (${hasKeys ? "exists" : "not created yet"})`,
      ].join(EOL) + EOL,
    )
  }),
)
