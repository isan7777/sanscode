import { Model } from "@opencode/core/model"
import { ModelAvailability } from "@opencode/core/model-availability"
import { Plugin } from "@opencode/core/plugin"
import { ModelNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "model.list",
        Effect.fn(function* (ctx) {
          const models = yield* Model.Service
          return yield* response(models.available(ctx.query.types))
        }),
      )
      .handle(
        "model.default",
        Effect.fn(function* () {
          const models = yield* Model.Service
          return yield* response(models.default())
        }),
      )
      .handle(
        "model.status",
        Effect.fn(function* (ctx) {
          const availability = yield* ModelAvailability.Service
          return yield* response(
            availability.statuses({
              providerID: ctx.query.providerID,
              includeDisconnected: ctx.query.includeDisconnected,
              types: ctx.query.types,
            }),
          )
        }),
      )
      .handle(
        "model.probe",
        Effect.fn(function* (ctx) {
          yield* Plugin.awaitActivation
          const availability = yield* ModelAvailability.Service
          return yield* response(availability.probe(ctx.payload))
        }),
      )
      .handle(
        "model.selectDefault",
        Effect.fn(function* (ctx) {
          const availability = yield* ModelAvailability.Service
          return yield* response(
            availability.selectDefault(ctx.payload).pipe(
              Effect.catchTag("ModelAvailability.ModelNotFoundError", (err) =>
                Effect.fail(
                  new ModelNotFoundError({
                    providerID: err.providerID,
                    modelID: err.modelID,
                    message: err.message,
                  }),
                ),
              ),
            ),
          )
        }),
      )
  }),
)
