import { EOL } from "node:os"
import { Effect, Option } from "effect"
import type { IntegrationPoolStrategy } from "@opencode/client"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient, location, request } from "../auth/shared"
import { resolvePoolIntegration } from "../integration/common"

const STRATEGIES = new Set<IntegrationPoolStrategy>(["least_loaded", "round_robin", "priority"])

function isStrategy(value: string): value is IntegrationPoolStrategy {
  return STRATEGIES.has(value as IntegrationPoolStrategy)
}

export default Runtime.handler(
  Commands.commands.pool.commands.strategy,
  Effect.fn("cli.pool.strategy")(function* (input) {
    const first = input.first
    const second = Option.getOrUndefined(input.second)
    const flagIntegration = Option.getOrUndefined(input.integration)

    let target: string | undefined = flagIntegration
    let rawStrategy: string | undefined

    if (second !== undefined) {
      if (flagIntegration) {
        return yield* Effect.fail(new Error("Do not pass both [integration] positional argument and --integration."))
      }
      target = first
      rawStrategy = second
    } else if (isStrategy(first)) {
      rawStrategy = first
    } else {
      return yield* Effect.fail(
        new Error(
          `Expected a strategy (least_loaded | round_robin | priority), got "${first}". Usage: sanscode pool strategy [integration] <strategy>`,
        ),
      )
    }

    if (!rawStrategy || !isStrategy(rawStrategy)) {
      return yield* Effect.fail(
        new Error(`Invalid strategy "${rawStrategy}". Choose one of: least_loaded, round_robin, priority.`),
      )
    }

    const client = yield* createClient()
    const integration = target ? yield* resolvePoolIntegration(client, target) : undefined

    yield* request((signal) =>
      client.pool.strategy.set(
        {
          ...(integration ? { integrationID: integration.id } : {}),
          strategy: rawStrategy,
          location,
        },
        { signal },
      ),
    )

    if (integration) {
      process.stdout.write(`Pool strategy for ${integration.name} (${integration.id}) set to "${rawStrategy}".${EOL}`)
    } else {
      process.stdout.write(`Default pool strategy set to "${rawStrategy}".${EOL}`)
    }
  }),
)
