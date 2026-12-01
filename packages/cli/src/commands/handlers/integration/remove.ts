import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { handlePromptErrors } from "../../../ui/prompt"
import { logout } from "../auth/logout"

export default Runtime.handler(
  Commands.commands.integration.commands.remove,
  Effect.fn("cli.integration.remove")((input) =>
    logout({
      target: Option.getOrUndefined(input.target),
      credential: Option.getOrUndefined(input.account),
    }).pipe(handlePromptErrors),
  ),
)
