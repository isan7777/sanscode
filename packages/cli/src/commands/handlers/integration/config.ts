import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { updatePoolAccount } from "./account-ops"

export default Runtime.handler(
  Commands.commands.integration.commands.config,
  Effect.fn("cli.integration.config")(function* (input) {
    if (Option.isSome(input.maxConcurrency) && input.unlimited) {
      return yield* Effect.fail(new Error("Pass either --max-concurrency or --unlimited, not both."))
    }
    if (input.enable && input.disable) {
      return yield* Effect.fail(new Error("Pass either --enable or --disable, not both."))
    }

    const enabled = input.enable ? true : input.disable ? false : undefined
    const priority = Option.getOrUndefined(input.priority)
    const weight = Option.getOrUndefined(input.weight)
    const maxConcurrency = input.unlimited ? null : Option.getOrUndefined(input.maxConcurrency)
    const resetHealth = input.resetHealth ? true : undefined

    if (
      enabled === undefined &&
      priority === undefined &&
      weight === undefined &&
      maxConcurrency === undefined &&
      resetHealth === undefined
    ) {
      return yield* Effect.fail(
        new Error(
          "No configuration changes provided. Pass one or more of --priority, --weight, --max-concurrency, --unlimited, --enable, --disable, or --reset-health.",
        ),
      )
    }

    return yield* updatePoolAccount({
      target: input.target,
      account: input.account,
      json: input.json,
      patch: {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(weight !== undefined ? { weight } : {}),
        ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
        ...(resetHealth !== undefined ? { resetHealth } : {}),
      },
    })
  }),
)
