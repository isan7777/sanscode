import { EOL } from "node:os"
import { Effect } from "effect"
import type { PoolAccountUpdateInput } from "@opencode/client"
import { createClient, location, request } from "../auth/shared"
import { fetchIntegrationPool, formatPoolSummary, resolveAccountKey } from "./common"

export type PoolAccountPatch = Omit<PoolAccountUpdateInput, "integrationID" | "accountKey" | "location">

export const updatePoolAccount = Effect.fn("cli.integration.account.update")(function* (input: {
  readonly target: string
  readonly account: string
  readonly patch: PoolAccountPatch
  readonly json?: boolean
}) {
  const client = yield* createClient()
  const summary = yield* fetchIntegrationPool(client, input.target)
  const accountKey = yield* resolveAccountKey(summary, input.account)
  const res = yield* request((signal) =>
    client.pool.account.update(
      {
        integrationID: summary.integrationID,
        accountKey,
        location,
        ...input.patch,
      },
      { signal },
    ),
  )

  if (input.json) {
    process.stdout.write(JSON.stringify(res.data, null, 2) + EOL)
    return
  }

  const updated = yield* fetchIntegrationPool(client, summary.integrationID)
  process.stdout.write(
    `Updated ${res.data.accountKey} (${res.data.label}) -> status=${res.data.status}, enabled=${res.data.enabled}, priority=${res.data.priority}, weight=${res.data.weight}, maxConcurrency=${res.data.maxConcurrency ?? "unbounded"}${EOL}${EOL}${formatPoolSummary(updated, true)}${EOL}`,
  )
})
