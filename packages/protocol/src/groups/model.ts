import { Model } from "@opencode/schema/model"
import { Location } from "@opencode/schema/location"
import { Provider } from "@opencode/schema/provider"
import { Schema, SchemaGetter } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { InvalidRequestError, ModelNotFoundError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const BooleanFromString = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value): "true" | "false" => (value ? "true" : "false")),
  }),
)

const ListQuery = Schema.Struct({
  ...LocationQuery.fields,
  types: Schema.optional(Schema.ArrayEnsure(Model.Type)).annotate({
    description: "Only list models of these types. Defaults to chat, the only type offered for sessions.",
  }),
})

const StatusQuery = Schema.Struct({
  ...LocationQuery.fields,
  providerID: Schema.optional(Provider.ID),
  includeDisconnected: BooleanFromString.pipe(Schema.optional),
  types: Schema.optional(Schema.ArrayEnsure(Model.Type)),
})

const SelectDefaultPayload = Schema.Struct({
  providerID: Provider.ID,
  modelID: Model.ID,
}).annotate({ identifier: "Model.SelectDefaultPayload" })

export const ModelGroup = HttpApiGroup.make("server.model")
  .add(
    HttpApiEndpoint.get("model.list", "/api/model", {
      query: ListQuery,
      success: Location.response(Schema.Array(Model.Info)),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "model.list",
          summary: "List models",
          description:
            "Retrieve the current snapshot of available models of the requested types, chat by default, ordered by release date within each type. The snapshot may precede initial plugin settlement.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("model.default", "/api/model/default", {
      query: LocationQuery,
      success: Location.response(Schema.UndefinedOr(Model.Info)),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "model.default",
          summary: "Get default model",
          description: "Retrieve the model used when a session has no explicit model selection.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("model.status", "/api/model/status", {
      query: StatusQuery,
      success: Location.response(Model.StatusSummary),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "model.status",
          summary: "Get live model availability status",
          description:
            "Return live model readiness combining connected accounts, pool cooldowns, runtime errors, probe results, and active CLI defaults.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("model.probe", "/api/model/probe", {
      query: LocationQuery,
      payload: Model.ProbePayload,
      success: Location.response(Model.ProbeResponse),
      error: [InvalidRequestError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "model.probe",
          summary: "Probe model availability",
          description: "Run minimal real inference checks against connected provider models and persist observed health.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("model.selectDefault", "/api/model/default", {
      query: LocationQuery,
      payload: SelectDefaultPayload,
      success: Location.response(Model.StatusSummary),
      error: [ModelNotFoundError, InvalidRequestError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "model.selectDefault",
          summary: "Set default model",
          description: "Persist and immediately activate the default CLI/session model.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "model",
      description: "Experimental model routes.",
    }),
  )
