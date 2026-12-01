import { EOL } from "node:os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient, loadIntegrations } from "../auth/shared"
import { fetchPoolOverview, formatIntegrationList } from "./common"

export default Runtime.handler(
  Commands.commands.integration.commands.list,
  Effect.fn("cli.integration.list")(function* (input) {
    const client = yield* createClient()
    const [integrations, overview] = yield* Effect.all([
      loadIntegrations(client),
      fetchPoolOverview(client),
    ])
    if (input.json) {
      const payload = input.all
        ? { overview, integrations }
        : overview.pools.flatMap((pool) => pool.accounts)
      process.stdout.write(JSON.stringify(payload, null, 2) + EOL)
      return
    }
    process.stdout.write(formatIntegrationList(integrations, overview, input.all) + EOL)
  }),
)
