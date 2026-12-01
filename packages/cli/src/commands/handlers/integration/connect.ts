import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { handlePromptErrors } from "../../../ui/prompt"
import { login } from "../auth/login"

export default Runtime.handler(
  Commands.commands.integration.commands.connect,
  Effect.fn("cli.integration.connect")((input) =>
    login({
      target: Option.getOrUndefined(input.target),
      method: Option.getOrUndefined(input.method),
      answer: input.answer,
      key: Option.getOrUndefined(input.apiKey) ?? Option.getOrUndefined(input.key),
      label: Option.getOrUndefined(input.label),
    }).pipe(handlePromptErrors),
  ),
)
