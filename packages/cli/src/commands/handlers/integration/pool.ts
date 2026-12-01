import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient } from "../auth/shared"
import {
  fetchIntegrationPool,
  fetchPoolOverview,
  formatPoolOverview,
  formatPoolSummary,
} from "./common"

export const runPoolView = Effect.fn("cli.integration.pool.view")(function* (input: {
  readonly target?: string
  readonly json: boolean
  readonly watch: boolean
  readonly detailed: boolean
}) {
  const client = yield* createClient()
  const renderOnce = Effect.gen(function* () {
    if (input.target) {
      const summary = yield* fetchIntegrationPool(client, input.target)
      return input.json ? JSON.stringify(summary, null, 2) : formatPoolSummary(summary, input.detailed)
    }
    const overview = yield* fetchPoolOverview(client)
    return input.json ? JSON.stringify(overview, null, 2) : formatPoolOverview(overview, input.detailed)
  })

  if (!input.watch) {
    process.stdout.write((yield* renderOnce) + EOL)
    return
  }

  while (true) {
    const output = yield* renderOnce
    if (process.stdout.isTTY) process.stdout.write("\x1Bc")
    process.stdout.write(output + EOL)
    yield* Effect.sleep("1 second")
  }
})

export default Runtime.handler(
  Commands.commands.integration.commands.pool,
  Effect.fn("cli.integration.pool")((input) =>
    runPoolView({
      target: Option.getOrUndefined(input.target),
      json: input.json,
      watch: input.watch,
      detailed: false,
    }),
  ),
)
