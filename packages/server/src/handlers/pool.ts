import { Integration } from "@opencode/core/integration"
import { IntegrationPool } from "@opencode/core/integration/pool"
import { Plugin } from "@opencode/core/plugin"
import { IntegrationNotFoundError, InvalidRequestError, PoolAccountNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const PoolHandler = HttpApiBuilder.group(Api, "server.pool", (handlers) =>
  handlers
    .handle(
      "pool.status",
      Effect.fn(function* () {
        const pool = yield* IntegrationPool.Service
        return yield* response(pool.overview())
      }),
    )
    .handle(
      "pool.activity",
      Effect.fn(function* (ctx) {
        const pool = yield* IntegrationPool.Service
        return yield* response(
          pool.listActivity({
            integrationID: ctx.query.integrationID,
            accountKey: ctx.query.accountKey,
            limit: ctx.query.limit,
            since: ctx.query.since,
          }),
        )
      }),
    )
    .handle(
      "pool.get",
      Effect.fn(function* (ctx) {
        const pool = yield* IntegrationPool.Service
        const summary = yield* pool.get(ctx.params.integrationID)
        if (!summary) {
          return yield* new IntegrationNotFoundError({
            integrationID: ctx.params.integrationID,
            message: `Integration not found: ${ctx.params.integrationID}`,
          })
        }
        return yield* response(Effect.succeed(summary))
      }),
    )
    .handle(
      "pool.account.update",
      Effect.fn(function* (ctx) {
        yield* Plugin.awaitActivation
        const integrations = yield* Integration.Service
        const pool = yield* IntegrationPool.Service
        if (!(yield* integrations.get(ctx.params.integrationID))) {
          return yield* new IntegrationNotFoundError({
            integrationID: ctx.params.integrationID,
            message: `Integration not found: ${ctx.params.integrationID}`,
          })
        }
        const { accountKey, ...patch } = ctx.payload
        const updated = yield* pool.updateAccount(ctx.params.integrationID, accountKey, patch)
        if (!updated) {
          return yield* new PoolAccountNotFoundError({
            integrationID: ctx.params.integrationID,
            accountKey,
            message: `Pool account not found: ${accountKey}`,
          })
        }
        return yield* response(Effect.succeed(updated))
      }),
    )
    .handle(
      "pool.strategy.set",
      Effect.fn(function* (ctx) {
        yield* Plugin.awaitActivation
        const integrations = yield* Integration.Service
        const pool = yield* IntegrationPool.Service
        if (ctx.payload.integrationID && !(yield* integrations.get(ctx.payload.integrationID))) {
          return yield* new IntegrationNotFoundError({
            integrationID: ctx.payload.integrationID,
            message: `Integration not found: ${ctx.payload.integrationID}`,
          })
        }
        yield* pool.setStrategy(ctx.payload)
      }),
    )
    .handle(
      "pool.reset",
      Effect.fn(function* (ctx) {
        const integrations = yield* Integration.Service
        const pool = yield* IntegrationPool.Service
        if (ctx.payload.integrationID && !(yield* integrations.get(ctx.payload.integrationID))) {
          return yield* new IntegrationNotFoundError({
            integrationID: ctx.payload.integrationID,
            message: `Integration not found: ${ctx.payload.integrationID}`,
          })
        }
        if (ctx.payload.safeOnly) {
          const outcome = yield* pool.resetSafe({
            integrationID: ctx.payload.integrationID,
            accountKey: ctx.payload.accountKey,
          })
          if (outcome.blocked.length > 0 && outcome.cleared.length === 0) {
            return yield* new InvalidRequestError({
              message: outcome.blocked.map((item) => `${item.label}: ${item.reason}`).join("; "),
              kind: "pool_reset_policy",
            })
          }
          return
        }
        yield* pool.reset(ctx.payload)
      }),
    ),
)
