import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { updatePoolAccount } from "./account-ops"

export default Runtime.handler(
  Commands.commands.integration.commands.disable,
  Effect.fn("cli.integration.disable")((input) =>
    updatePoolAccount({
      target: input.target,
      account: input.account,
      patch: { enabled: false },
    }),
  ),
)
