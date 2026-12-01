import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient, location, request } from "../auth/shared"
import { fetchIntegrationPool, resolveAccountKey, resolvePoolIntegration } from "../integration/common"

export default Runtime.handler(
  Commands.commands.pool.commands.reset,
  Effect.fn("cli.pool.reset")(function* (input) {
    const target = Option.getOrUndefined(input.target)
    const rawAccount = Option.getOrUndefined(input.account)

    if (rawAccount && !target) {
      return yield* Effect.fail(new Error("Pass an integration target when using --account."))
    }

    const client = yield* createClient()
    const integration = target ? yield* resolvePoolIntegration(client, target) : undefined
    const accountKey =
      integration && rawAccount
        ? yield* resolveAccountKey(yield* fetchIntegrationPool(client, integration.id), rawAccount)
        : undefined

    yield* request((signal) =>
      client.pool.reset(
        {
          ...(integration ? { integrationID: integration.id } : {}),
          ...(accountKey ? { accountKey } : {}),
          location,
        },
        { signal },
      ),
    )

    if (accountKey && integration) {
      process.stdout.write(`Reset pool health and rate-limit state for ${accountKey} (${integration.id}).${EOL}`)
    } else if (integration) {
      process.stdout.write(`Reset pool health and rate-limit state for all accounts in ${integration.name} (${integration.id}).${EOL}`)
    } else {
      process.stdout.write(`Reset pool health and rate-limit state across all integrations.${EOL}`)
    }
  }),
)
