import { define } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../../app.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { PublicConfig } from "../../public-config.js"
import { PublicMode } from "../../public-mode.js"
import type { PluginInternal } from "../internal.js"

const RemoteModelsResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
    }),
  ),
})
const decodeRemoteModels = HttpClientResponse.schemaBodyJson(RemoteModelsResponse)

function toConfiguredModel(providerID: Provider.ID, modelID: string, spec: PublicConfig.ModelSpec): Model.Info {
  const defaults = Model.Info.default(providerID, Model.ID.make(modelID))
  return {
    ...defaults,
    name: spec.name ?? modelID,
    limit: {
      context: spec.context ?? defaults.limit.context,
      output: spec.output ?? defaults.limit.output,
    },
    capabilities: {
      ...defaults.capabilities,
      ...(spec.tools !== undefined ? { tools: spec.tools } : {}),
      ...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
    },
  }
}

const discoverModels = Effect.fn("PublicProviderPlugin.discoverModels")(function* (input: {
  readonly baseURL: string
  readonly apiKey?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly userAgent: string
}) {
  const http = yield* Effect.serviceOption(HttpClient.HttpClient)
  if (Option.isNone(http)) return [] as string[]
  const endpoint = `${input.baseURL.replace(/\/+$/, "")}/models`
  let req = HttpClientRequest.get(endpoint).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.setHeader("User-Agent", input.userAgent),
  )
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    req = HttpClientRequest.setHeader(req, k, v)
  }
  if (input.apiKey) {
    req = HttpClientRequest.bearerToken(req, input.apiKey)
  }
  const response = yield* http.value.execute(req).pipe(
    Effect.flatMap(decodeRemoteModels),
    Effect.timeout("3 seconds"),
    Effect.option,
  )
  if (Option.isNone(response)) return [] as string[]
  return response.value.data
    .map((item) => item.id.trim())
    .filter(Boolean)
    .toSorted((a, b) => a.localeCompare(b))
})

export const PublicProviderPlugin = define({
  id: "opencode.provider.public",
  effect: Effect.fn("PublicProviderPlugin")(function* (ctx) {
    if (!(yield* PublicMode.isEnabled())) return

    const serviceOpt = yield* Effect.serviceOption(PublicConfig.Service)
    const snapshot = yield* Option.isSome(serviceOpt)
      ? serviceOpt.value.load().pipe(Effect.orElseSucceed(() => undefined))
      : Effect.gen(function* () {
          const globalOpt = yield* Effect.serviceOption(Global.Service)
          if (Option.isNone(globalOpt)) return undefined
          return yield* PublicConfig.readRaw(globalOpt.value.config).pipe(Effect.orElseSucceed(() => undefined))
        })

    if (!snapshot?.config.providers) return

    const entries = Object.entries(snapshot.config.providers).filter(([, spec]) => spec.enabled !== false)
    if (entries.length === 0) return

    const userAgent = App.useragent(ctx.app)
    const resolved = yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* ([id, spec]) {
        const providerID = Provider.ID.make(id)
        const apiKey = snapshot.keys.get(id)
        const configuredModels = Object.entries(spec.models ?? {}).map(([modelID, modelSpec]) =>
          toConfiguredModel(providerID, modelID, modelSpec),
        )
        const models =
          configuredModels.length > 0
            ? configuredModels
            : (yield* discoverModels({
                baseURL: spec.baseURL,
                apiKey,
                headers: spec.headers,
                userAgent,
              })).map((modelID) => toConfiguredModel(providerID, modelID, {}))

        return {
          id: providerID,
          spec,
          apiKey,
          models,
        }
      }),
      { concurrency: "unbounded" },
    )

    const normalizePackage = (pkg: string) =>
      pkg.startsWith("@opencode/ai/") || pkg.startsWith("aisdk:") ? pkg : Provider.aisdk(pkg)

    yield* ctx.provider.transform((editor) => {
      for (const item of resolved) {
        editor.add({
          info: {
            id: item.id,
            name: item.spec.name ?? item.id,
            activation: "enabled",
            package: normalizePackage(item.spec.package ?? "@opencode/ai/providers/openai-compatible"),
            settings: {
              ...(item.spec.options ?? {}),
              baseURL: item.spec.baseURL,
              ...(item.apiKey ? { apiKey: item.apiKey } : {}),
            },
            ...(item.spec.headers ? { headers: item.spec.headers } : {}),
          },
          models: item.models,
        })
      }
    })
  }),
} satisfies PluginInternal.InternalPlugin)
