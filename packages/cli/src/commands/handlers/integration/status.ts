import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { runPoolView } from "./pool"

export default Runtime.handler(
  Commands.commands.integration.commands.status,
  Effect.fn("cli.integration.status")((input) =>
    runPoolView({
      target: Option.getOrUndefined(input.target),
      json: input.json,
      watch: input.watch,
      detailed: true,
    }),
  ),
)
