import { Integration } from "@opencode/schema/integration"
import { IntegrationPool } from "@opencode/schema/integration-pool"
import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { IntegrationNotFoundError, InvalidRequestError, PoolAccountNotFoundError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const AccountUpdatePayload = Schema.Struct({
  accountKey: Schema.String,
  ...IntegrationPool.AccountPatch.fields,
}).annotate({ identifier: "IntegrationPool.AccountUpdatePayload" })

const ActivityQuery = Schema.Struct({
  ...LocationQuery.fields,
  integrationID: Schema.optional(Integration.ID),
  accountKey: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString),
  since: Schema.optional(Schema.NumberFromString),
}).annotate({ identifier: "IntegrationPool.ActivityQuery" })

export const PoolGroup = HttpApiGroup.make("server.pool")
  .add(
    HttpApiEndpoint.get("pool.status", "/api/pool", {
      query: LocationQuery,
      success: Location.response(IntegrationPool.Overview),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "pool.status",
          summary: "Get integration pool status",
          description: "Return live multi-account pool metrics, capacities, strategies, and account statuses across all integrations.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("pool.activity", "/api/pool/activity", {
      query: ActivityQuery,
      success: Location.response(Schema.Array(IntegrationPool.ActivityEntry)),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "pool.activity",
          summary: "Get pool activity events",
          description: "Return recent sanitized request, rotation, rate-limit, retry, and cooldown activity events.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("pool.get", "/api/pool/:integrationID", {
      params: { integrationID: Integration.ID },
      query: LocationQuery,
      success: Location.response(IntegrationPool.IntegrationSummary),
      error: [IntegrationNotFoundError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "pool.get",
          summary: "Get pool for an integration",
          description: "Return pool summary and account details for a single integration.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.patch("pool.account.update", "/api/pool/:integrationID/account", {
      params: { integrationID: Integration.ID },
      query: LocationQuery,
      payload: AccountUpdatePayload,
      success: Location.response(IntegrationPool.AccountInfo),
      error: [IntegrationNotFoundError, PoolAccountNotFoundError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "pool.account.update",
          summary: "Configure a pool account",
          description: "Enable, disable, adjust priority/weight/maxConcurrency, or reset health for a pooled account.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("pool.strategy.set", "/api/pool/strategy", {
      query: LocationQuery,
      payload: IntegrationPool.StrategyInput,
      success: HttpApiSchema.NoContent,
      error: [IntegrationNotFoundError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "pool.strategy.set",
          summary: "Set pool scheduling strategy",
          description: "Set the scheduling strategy globally or for a specific integration.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("pool.reset", "/api/pool/reset", {
      query: LocationQuery,
      payload: IntegrationPool.ResetInput,
      success: HttpApiSchema.NoContent,
      error: [IntegrationNotFoundError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "pool.reset",
          summary: "Reset pool health counters",
          description: "Clear cooldowns, auth errors, and failure counters across the pool, one integration, or one account.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "pool",
      description: "Multi-account integration pool management and concurrency metrics.",
    }),
  )
