import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { AIError, InvalidRequestError, LanguageModel, ProviderInternalError } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { TestLLM } from "@opencode/ai/testing"
import { AISDK } from "@opencode/core/aisdk"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Integration } from "@opencode/core/integration"
import { IntegrationPool } from "@opencode/core/integration/pool"
import { IntegrationPoolState } from "@opencode/core/integration/pool-state"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model, Info as ModelInfo } from "@opencode/core/model"
import { ModelAvailability } from "@opencode/core/model-availability"
import { ModelHealth, classifyModelFailure } from "@opencode/core/model-health"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Provider } from "@opencode/core/provider"
import { PublicConfig } from "@opencode/core/public-config"
import { PublicMode } from "@opencode/core/public-mode"
import { AbsolutePath } from "@opencode/core/schema"
import { Credential as CredentialSchema } from "@opencode/schema/credential"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Npm } from "@opencode/util/npm"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const googleID = Provider.ID.google
const googleIntID = Integration.ID.make("google")
const anthropicID = Provider.ID.anthropic
const anthropicIntID = Integration.ID.make("anthropic")
const loc = location({ directory: AbsolutePath.make("/model-availability-test") })

const testConfigPatches: Array<{ model?: string | null }> = []
let currentConfiguredDefault: { providerID: Provider.ID; modelID: Model.ID } | undefined

const mockConfigLayer = Layer.succeed(
  Config.Service,
  Config.Service.of({
    entries: () => Effect.succeed([]),
    changes: () => Stream.empty,
    update: (patch) =>
      Effect.sync(() => {
        testConfigPatches.push(patch)
        if (patch.model) {
          const idx = patch.model.indexOf("/")
          if (idx > 0) {
            currentConfiguredDefault = {
              providerID: Provider.ID.make(patch.model.slice(0, idx)),
              modelID: Model.ID.make(patch.model.slice(idx + 1)),
            }
          }
        }
      }),
    reload: () => Effect.void,
  }),
)

const mockAisdkLayer = Layer.mock(AISDK.Service, {
  hook: {
    sdk: () => Effect.die("unused"),
    language: () => Effect.die("unused"),
  },
  model: (runtimeInfo) =>
    Effect.succeed(
      LanguageModel.make({
        id: runtimeInfo.modelID,
        provider: runtimeInfo.providerID,
        route: OpenAIChat.route,
      }),
    ),
})

const mockNpmLayer = Layer.mock(Npm.Service, {
  add: () => Effect.die("unused"),
  which: () => Effect.die("unused"),
})

const testLlmLayer = TestLLM.testLayer({
  fallback: TestLLM.text("OK", "probe"),
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      ModelHealth.node,
      ModelAvailability.node,
      Model.node,
      Provider.node,
      Integration.node,
      IntegrationPoolState.node,
      IntegrationPool.node,
      ModelResolver.node,
      Credential.node,
      Bus.node,
      KV.node,
      PublicMode.node,
      PublicConfig.node,
    ]),
    [
      Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(loc))),
      Config.node.replace(mockConfigLayer),
      AISDK.node.replace(mockAisdkLayer),
      Npm.node.replace(mockNpmLayer),
      llmClient.replace(testLlmLayer as unknown as Layer.Layer<any>),
    ],
  ).pipe(Layer.provideMerge(testLlmLayer)),
)

const setupCatalogAndAccounts = Effect.fnUntraced(function* () {
  const integrations = yield* Integration.Service
  const providers = yield* Provider.Service
  const models = yield* Model.Service
  const credentials = yield* Credential.Service

  yield* integrations.transform((editor) => {
    editor.update(googleIntID, (draft) => {
      draft.name = "Google"
    })
    editor.method.update({ integrationID: googleIntID, method: { type: "key", label: "API Key" } })
    editor.update(anthropicIntID, (draft) => {
      draft.name = "Anthropic"
    })
    editor.method.update({ integrationID: anthropicIntID, method: { type: "key", label: "API Key" } })
  })

  yield* providers.transform((editor) => {
    editor.add({
      info: {
        id: googleID,
        name: "Google",
        integrationID: googleIntID,
        activation: "auto",
        package: Provider.aisdk("@ai-sdk/google"),
      },
      models: [
        ModelInfo.make({
          ...ModelInfo.default(googleID, Model.ID.make("gemini-3.5-flash-lite")),
          name: "Gemini 3.5 Flash Lite",
          package: Provider.aisdk("@ai-sdk/google"),
          status: "active",
          enabled: true,
        }),
        ModelInfo.make({
          ...ModelInfo.default(googleID, Model.ID.make("gemini-2.5-flash-lite")),
          name: "Gemini 2.5 Flash Lite",
          package: Provider.aisdk("@ai-sdk/google"),
          status: "active",
          enabled: true,
        }),
        ModelInfo.make({
          ...ModelInfo.default(googleID, Model.ID.make("gemini-2.5-flash-lite-fast")),
          modelID: Model.ID.make("gemini-2.5-flash-lite"),
          name: "Gemini 2.5 Flash Lite Fast",
          package: Provider.aisdk("@ai-sdk/google"),
          experimental: { speed: { base: Model.ID.make("gemini-2.5-flash-lite"), id: "fast", faster: true } },
          status: "active",
          enabled: true,
        }),
        ModelInfo.make({
          ...ModelInfo.default(googleID, Model.ID.make("gemini-2.5-pro")),
          name: "Gemini 2.5 Pro",
          package: Provider.aisdk("@ai-sdk/google"),
          status: "active",
          enabled: true,
        }),
      ],
    })
    editor.add({
      info: {
        id: anthropicID,
        name: "Anthropic",
        integrationID: anthropicIntID,
        activation: "auto",
        package: Provider.aisdk("@ai-sdk/anthropic"),
      },
      models: [
        ModelInfo.make({
          ...ModelInfo.default(anthropicID, Model.ID.make("claude-sonnet-4")),
          name: "Claude Sonnet 4",
          package: Provider.aisdk("@ai-sdk/anthropic"),
          status: "active",
          enabled: true,
        }),
      ],
    })
  })

  // Apply configured default inside Model.transform when test simulates Config propagation.
  yield* models.transform((editor) => {
    if (currentConfiguredDefault) {
      editor.default.set(currentConfiguredDefault.providerID, currentConfiguredDefault.modelID)
    }
  })

  yield* credentials.create({
    integrationID: googleIntID,
    label: "Google 1",
    value: CredentialSchema.Key.make({ type: "key", key: "AIza-test-google-1" }),
  })
  yield* credentials.create({
    integrationID: googleIntID,
    label: "Google 2",
    value: CredentialSchema.Key.make({ type: "key", key: "AIza-test-google-2" }),
  })
})

describe("ModelHealth & ModelAvailability", () => {
  it.live("classifies retired/deprecated API errors accurately without false runtime positives", () =>
    Effect.sync(() => {
      const retired = new AIError({
        reason: new InvalidRequestError({
          message: "This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite.",
        }),
      })
      expect(classifyModelFailure(retired, "runtime")?.status).toBe("deprecated")
      expect(classifyModelFailure(retired, "probe")?.status).toBe("deprecated")

      const promptIssue = new AIError({
        reason: new InvalidRequestError({
          message: "Tool input parameter 'foo' must be a string",
        }),
      })
      // Runtime prompt validation issues must NOT ban the model globally; minimal probes treat 400 on trivial prompt as unavailable.
      expect(classifyModelFailure(promptIssue, "runtime")).toBeUndefined()
      expect(classifyModelFailure(promptIssue, "probe")?.status).toBe("unavailable")
    }),
  )

  it.live("detects active vs deprecated models via probe without poisoning accounts and tracks model-scoped cooldowns", () =>
    Effect.gen(function* () {
      testConfigPatches.length = 0
      currentConfiguredDefault = undefined
      yield* setupCatalogAndAccounts()
      const availability = yield* ModelAvailability.Service
      const pool = yield* IntegrationPool.Service
      const llm = yield* TestLLM.Test

      yield* llm.serve((req) => {
        if (req.model.id === "gemini-2.5-flash-lite") {
          return Stream.fail(
            new AIError({
              reason: new InvalidRequestError({
                message: "This model models/gemini-2.5-flash-lite is no longer available to new users.",
              }),
            }),
          )
        }
        return TestLLM.text("OK", "probe")
      })

      // Before probing: Google models are ready (unprobed), Anthropic is disconnected.
      const before = yield* availability.statuses({ includeDisconnected: true })
      expect(before.models.find((m) => m.id === "gemini-3.5-flash-lite")?.status).toBe("ready")
      expect(before.models.find((m) => m.id === "gemini-2.5-flash-lite")?.status).toBe("ready")
      expect(before.models.find((m) => m.id === "claude-sonnet-4")?.status).toBe("disconnected")

      // Probe gemini-2.5-flash-lite individually -> both it and its speed variant -fast become deprecated via base inheritance!
      const singleDeprecated = yield* availability.probe({
        providerID: googleID,
        modelID: Model.ID.make("gemini-2.5-flash-lite"),
      })
      expect(singleDeprecated.probed).toBe(1)
      expect(singleDeprecated.summary.models.find((m) => m.id === "gemini-2.5-flash-lite")?.status).toBe("deprecated")
      expect(singleDeprecated.summary.models.find((m) => m.id === "gemini-2.5-flash-lite-fast")?.status).toBe("deprecated")

      // Probe remaining Google models -> 3.5-flash-lite + 2.5-pro succeed -> active.
      const probeRes = yield* availability.probe({ providerID: googleID })
      expect(probeRes.probed).toBe(4)
      expect(probeRes.active).toBe(2)
      expect(probeRes.inactive).toBe(2)

      const m35 = probeRes.summary.models.find((m) => m.id === "gemini-3.5-flash-lite")!
      const m25Lite = probeRes.summary.models.find((m) => m.id === "gemini-2.5-flash-lite")!
      const m25LiteFast = probeRes.summary.models.find((m) => m.id === "gemini-2.5-flash-lite-fast")!
      expect(m35.status).toBe("active")
      expect(m35.verified).toBe(true)
      expect(m35.lastLatencyMs).not.toBeNull()
      expect(m25Lite.status).toBe("deprecated")
      expect(m25LiteFast.status).toBe("deprecated")
      expect(m25Lite.verified).toBe(false)
      expect(m25Lite.lastError).toContain("no longer available")

      // Crucially: deprecated model error did NOT poison the two Google accounts!
      const poolSummary = yield* pool.get(googleIntID)
      expect(poolSummary?.availableAccounts).toBe(2)

      // Now simulate model-scoped 503 overload on gemini-2.5-pro across both accounts:
      // gemini-2.5-pro becomes "cooldown" while gemini-3.5-flash-lite stays "active"!
      for (const _acc of poolSummary!.accounts) {
        const leaseOpt = yield* pool.acquire({
          integrationID: googleIntID,
          modelID: "gemini-2.5-pro",
          excludedAccountKeys: undefined,
        })
        if (leaseOpt._tag === "Some") {
          const overload = new AIError({
            reason: new ProviderInternalError({
              message: "gemini-2.5-pro is currently experiencing high demand",
            }),
          })
          yield* leaseOpt.value.releaseFailure(pool.classifyError(overload, undefined, "gemini-2.5-pro"))
        }
      }

      const afterCooldown = yield* availability.statuses({ providerID: googleID })
      expect(afterCooldown.models.find((m) => m.id === "gemini-2.5-pro")?.status).toBe("cooldown")
      expect(afterCooldown.models.find((m) => m.id === "gemini-3.5-flash-lite")?.status).toBe("active")

      // Persist default model selection cleanly via Config.update
      currentConfiguredDefault = { providerID: googleID, modelID: Model.ID.make("gemini-3.5-flash-lite") }
      yield* Model.Service.use((svc) => svc.reload())
      const selectedSummary = yield* availability.selectDefault({
        providerID: googleID,
        modelID: Model.ID.make("gemini-3.5-flash-lite"),
      })
      expect(testConfigPatches.some((p) => p.model === "google/gemini-3.5-flash-lite")).toBe(true)
      expect(selectedSummary.defaultModel).toBe("google/gemini-3.5-flash-lite")
    }),
  )
})
