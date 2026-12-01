import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { runPoolView } from "../integration/pool"

export default Runtime.handler(
  Commands.commands.pool.commands.status,
  Effect.fn("cli.pool.status")((input) =>
    runPoolView({
      target: Option.getOrUndefined(input.target),
      json: input.json,
      watch: input.watch,
      detailed: true,
    }),
  ),
)
