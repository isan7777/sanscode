import { PublicMode } from "@opencode/util/public-mode"
import { Effect, Option } from "effect"
import { Anonymous, Commands, Public } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerProcess } from "../../server-process"

export default Runtime.handler(
  Commands.commands.serve,
  Effect.fnUntraced(function* (input) {
    if (input.service && input.stdio) return yield* Effect.fail(new Error("--service and --stdio cannot be combined"))
    const publicFlag =
      (yield* Effect.serviceOption(Public)).pipe(Option.getOrElse(() => false)) ||
      (yield* Effect.serviceOption(Anonymous)).pipe(Option.getOrElse(() => false)) ||
      PublicMode.isEnvEnabled()
    if (input.service && publicFlag) {
      return yield* Effect.fail(new Error("Background service cannot run with --public or --anonymous."))
    }
    return yield* ServerProcess.run({
      mode: input.service ? "service" : input.stdio ? "stdio" : "default",
      hostname: Option.getOrUndefined(input.hostname),
      port: Option.getOrUndefined(input.port),
      cors: input.cors.length > 0 ? input.cors : undefined,
      public: publicFlag,
    })
  }),
)
