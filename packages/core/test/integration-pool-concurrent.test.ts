import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Layer, Logger, Option, Ref, Stream } from "effect"
import { Headers } from "effect/http"
import {
  AIError,
  AuthenticationError,
  InvalidRequestError,
  LLMEvent,
  LLMClient,
  Message,
  ProviderInternalError,
  RateLimitError,
  SystemPart,
  type LLMRequest,
} from "@opencode/ai/effect"
import { compileRequest } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Integration } from "@opencode/core/integration"
import { IntegrationPool } from "@opencode/core/integration/pool"
import { Location } from "@opencode/core/location"
import { ID, Info as ModelInfo, Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTitle } from "@opencode/core/session/title"
import { Credential as CredentialSchema } from "@opencode/schema/credential"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const google = Integration.ID.make("google")
const googleProviderID = Provider.ID.make("google")

const geminiFlash = ModelInfo.make({
  ...ModelInfo.default(googleProviderID, ID.make("gemini-3.8-flash")),
  modelID: ID.make("gemini-3.8-flash"),
  providerID: googleProviderID,
  name: "Gemini 3.8 Flash",
  package: "@opencode/ai/providers/google",
  settings: {},
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  cost: [],
  status: "active",
  enabled: true,
  limit: { context: 1_000_000, output: 8_192 },
})

const gemmaModel = ModelInfo.make({
  ...geminiFlash,
  id: ID.make("gemma-4-26b-a4b-it"),
  modelID: ID.make("gemma-4-26b-a4b-it"),
  name: "Gemma 4 26B",
})

const googleModels = [geminiFlash, gemmaModel]

const mockProviderService = Layer.mock(Provider.Service, {
  get: (id) =>
    Effect.succeed(
      id === googleProviderID
        ? ({
            id: googleProviderID,
            integrationID: google,
            name: "Google",
            activation: "enabled",
            package: "@opencode/ai/providers/google",
          } as Provider.Info)
        : undefined,
    ),
})

const mockModelService = Layer.mock(Model.Service, {
  get: (_providerID, modelID) => Effect.succeed(googleModels.find((m) => m.id === modelID)),
  available: () => Effect.succeed(googleModels),
  default: () => Effect.succeed(geminiFlash),
  small: () => Effect.succeed(undefined),
})

const itPool = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Credential.node,
      Integration.node,
      IntegrationPool.node,
      ModelResolver.node,
      Location.node,
      App.node,
    ]),
    [
      Provider.node.replace(mockProviderService),
      Model.node.replace(mockModelService),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project-google-pool") })),
    ],
  ),
)

const setupGoogle = Effect.gen(function* () {
  const integrations = yield* Integration.Service
  yield* integrations.transform((editor) => {
    editor.update(google, (info) => {
      info.name = "Google"
    })
    editor.method.update({ integrationID: google, method: { type: "key", label: "API Key" } })
  })
})

const addGoogleAccount = (label: string, key: string) =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const created = yield* credentials.create({
      integrationID: google,
      label,
      value: CredentialSchema.Key.make({ type: "key", key }),
    })
    return `credential:${created.id}`
  })

const applyAuthHeaders = (request: {
  readonly model: Parameters<typeof compileRequest>[0]["model"]
  readonly system: Parameters<typeof compileRequest>[0]["system"]
  readonly messages: Parameters<typeof compileRequest>[0]["messages"]
  readonly tools: Parameters<typeof compileRequest>[0]["tools"]
}) =>
  Effect.gen(function* () {
    const compiled = yield* compileRequest(request)
    const headers = yield* compiled.model.route.auth
      .apply({
        request: {},
        method: "POST",
        url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent",
        body: JSON.stringify(compiled.body),
        headers: Headers.empty,
      })
      .pipe(Effect.orDie)
    return headers["x-goog-api-key"]
  })

const compileGoogleKey = (modelInfo: ModelInfo) =>
  Effect.gen(function* () {
    const resolver = yield* ModelResolver.Service
    const resolved = yield* resolver.resolveModel(modelInfo)
    const apiKeyHeader = yield* applyAuthHeaders({
      model: resolved.model,
      system: [SystemPart.make("system")],
      messages: [Message.user("hello")],
      tools: [],
    })
    return {
      resolved,
      apiKeyHeader,
    }
  })

describe("Multi-Account Google Pool Isolation, Rotation & Concurrency", () => {
  itPool.live("connects two Google accounts with distinct credentials and resolves both in parallel without mix-up", () =>
    Effect.gen(function* () {
      yield* setupGoogle
      const pool = yield* IntegrationPool.Service
      const keyA = "AIzaGoogleAlphaSecretKey_1111111111111111111"
      const keyB = "AIzaGoogleBravoSecretKey_2222222222222222222"
      const acctA = yield* addGoogleAccount("Google Alpha", keyA)
      const acctB = yield* addGoogleAccount("Google Bravo", keyB)

      const summary = yield* pool.get(google)
      expect(summary?.totalAccounts).toBe(2)
      expect(summary?.availableAccounts).toBe(2)

      const entered = yield* Ref.make(0)
      const bothEntered = yield* Deferred.make<void>()
      const peakInFlight = yield* Ref.make(0)

      const results = yield* Effect.all(
        ["ses_g_1", "ses_g_2"].map((sessionID) =>
          pool.runWithFailover({
            integrationID: google,
            sessionID,
            modelID: geminiFlash.id,
            run: (lease) =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(entered, (n) => n + 1)
                const snap = yield* pool.get(google)
                yield* Ref.update(peakInFlight, (prev) => Math.max(prev, snap?.inFlightRequests ?? 0))

                const { apiKeyHeader } = yield* compileGoogleKey(geminiFlash)

                if (count === 2) {
                  Deferred.doneUnsafe(bothEntered, Exit.void)
                } else {
                  yield* Deferred.await(bothEntered)
                }

                return { accountKey: lease!.accountKey, apiKeyHeader }
              }),
          }),
        ),
        { concurrency: "unbounded" },
      )

      expect(yield* Ref.get(peakInFlight)).toBe(2)
      expect(new Set(results.map((r) => r.accountKey))).toEqual(new Set([acctA, acctB]))

      const byAccount = new Map(results.map((r) => [r.accountKey, r.apiKeyHeader]))
      expect(byAccount.get(acctA)).toBe(keyA)
      expect(byAccount.get(acctB)).toBe(keyB)
    }),
  )

  itPool.live("isolates per-account and model-scoped cooldowns and auto-recovers after cooldown expiry", () =>
    Effect.gen(function* () {
      yield* setupGoogle
      const pool = yield* IntegrationPool.Service
      const acctA = yield* addGoogleAccount("Google A", "AIzaGoogleKeyA_333333333333333333333333")
      const acctB = yield* addGoogleAccount("Google B", "AIzaGoogleKeyB_444444444444444444444444")

      // Force Account A to be selected first
      yield* pool.updateAccount(google, acctA, { priority: 10 })
      yield* pool.setStrategy({ integrationID: google, strategy: "priority" })

      // Request 1 hits Google's real model-scoped rate limit error on Account A for gemini-3.8-flash;
      // failover immediately uses Account B within the same call.
      const failoverAttempted: string[] = []
      const recoveredResult = yield* pool.runWithFailover({
        integrationID: google,
        modelID: geminiFlash.id,
        run: (lease) =>
          Effect.gen(function* () {
            failoverAttempted.push(lease!.accountKey)
            if (lease!.accountKey === acctA) {
              return yield* new AIError({
                reason: new RateLimitError({
                  message:
                    "Rate limit exceeded for model gemini-3.8-flash (limit: 20 requests per day on Free Tier). Please retry in 80ms.",
                  retryAfterMs: 80,
                }),
              })
            }
            return yield* compileGoogleKey(geminiFlash).pipe(Effect.map((r) => ({ acct: lease!.accountKey, key: r.apiKeyHeader })))
          }),
      })

      expect(failoverAttempted).toEqual([acctA, acctB])
      expect(recoveredResult.acct).toBe(acctB)
      expect(recoveredResult.key).toBe("AIzaGoogleKeyB_444444444444444444444444")

      // Account A should have a model-scoped cooldown for gemini-3.8-flash, NOT an account-wide lockout,
      // and Account B must stay 100% healthy!
      const midSummary = yield* pool.get(google)
      const viewA = midSummary!.accounts.find((a) => a.accountKey === acctA)!
      const viewB = midSummary!.accounts.find((a) => a.accountKey === acctB)!
      expect(viewB.status).toBe("ready")
      expect(viewB.cooldownUntil).toBeNull()
      expect(viewA.scopedCooldowns?.some((s) => s.scopeType === "model" && s.scopeKey === "model:gemini-3.8-flash")).toBe(true)

      // Account B continues serving gemini-3.8-flash while Account A's model cooldown is active
      const flashPick = yield* pool.runWithFailover({
        integrationID: google,
        modelID: geminiFlash.id,
        run: (lease) => Effect.succeed(lease!.accountKey),
      })
      expect(flashPick).toBe(acctB)

      // Switching to ANOTHER model (gemma-4-26b-a4b-it) can STILL use Account A despite gemini-3.8-flash cooldown!
      const gemmaPick = yield* pool.runWithFailover({
        integrationID: google,
        modelID: gemmaModel.id,
        run: (lease) => Effect.succeed(lease!.accountKey),
      })
      expect(gemmaPick).toBe(acctA)

      // Wait for Account A's 80ms cooldown on gemini-3.8-flash to expire naturally without pool reset
      yield* Effect.sleep("130 millis")

      // Priority is back on Account A -> Account A automatically recovers and serves gemini-3.8-flash again!
      const postExpiryPick = yield* pool.runWithFailover({
        integrationID: google,
        modelID: geminiFlash.id,
        run: (lease) => Effect.succeed(lease!.accountKey),
      })
      expect(postExpiryPick).toBe(acctA)
    }),
  )

  itPool.live("rotates evenly sequentially across recovered ready accounts under least_loaded without failure starvation", () =>
    Effect.gen(function* () {
      yield* setupGoogle
      const pool = yield* IntegrationPool.Service
      const acctA = yield* addGoogleAccount("Google 1", "AIzaRotKey1_555555555555555555555555")
      const acctB = yield* addGoogleAccount("Google 2", "AIzaRotKey2_666666666666666666666666")
      yield* pool.setStrategy({ integrationID: google, strategy: "least_loaded" })

      // Simulate an expired failure on Account A (consecutiveFailures=1) while Account B had 0 failures
      const l = Option.getOrThrow(yield* pool.acquire({ integrationID: google }))
      yield* l.releaseFailure({
        kind: "internal",
        retryAfterMs: 40,
        message: "Transient overload",
      })
      yield* Effect.sleep("60 millis")

      // Sequential calls now must rotate evenly across A and B instead of permanently pinning one account
      const picks: string[] = []
      for (let i = 0; i < 4; i++) {
        const res = yield* pool.runWithFailover({
          integrationID: google,
          run: (lease) => Effect.succeed(lease!.accountKey),
        })
        picks.push(res)
      }
      expect(picks.filter((p) => p === acctA)).toHaveLength(2)
      expect(picks.filter((p) => p === acctB)).toHaveLength(2)
    }),
  )

  itPool.live("avoids deadlock under heavy concurrent contention with failures and bounded maxConcurrency", () =>
    Effect.gen(function* () {
      yield* setupGoogle
      const pool = yield* IntegrationPool.Service
      const acctA = yield* addGoogleAccount("Concurrent A", "AIzaConcA_77777777777777777777777")
      const acctB = yield* addGoogleAccount("Concurrent B", "AIzaConcB_88888888888888888888888")
      yield* pool.updateAccount(google, acctA, { maxConcurrency: 2 })
      yield* pool.updateAccount(google, acctB, { maxConcurrency: 2 })

      const outcomes = yield* Effect.all(
        Array.from({ length: 16 }, (_, idx) =>
          Effect.exit(
            pool.runWithFailover({
              integrationID: google,
              sessionID: `ses_stress_${idx}`,
              modelID: geminiFlash.id,
              waitTimeoutMs: 5_000,
              run: (lease) =>
                Effect.gen(function* () {
                  yield* Effect.sleep("15 millis")
                  if (idx % 5 === 0) {
                    return yield* new AIError({
                      reason: new InvalidRequestError({ message: "Bad request payload" }),
                    })
                  }
                  return lease!.accountKey
                }),
            }),
          ),
        ),
        { concurrency: "unbounded" },
      )

      expect(outcomes).toHaveLength(16)
      const after = yield* pool.get(google)
      expect(after!.inFlightRequests).toBe(0)
      expect(after!.queuedRequests).toBe(0)
    }),
  )

  itPool.live("emits masked diagnostic logs with status, active count, cooldown, reason, and zero leaked secrets", () =>
    Effect.gen(function* () {
      yield* setupGoogle
      const pool = yield* IntegrationPool.Service
      const secretA = "AIzaSecretDiagnosticAlpha_99999999999"
      const secretB = "AIzaSecretDiagnosticBravo_00000000000"
      yield* addGoogleAccount("Diag A", secretA)
      yield* addGoogleAccount("Diag B", secretB)

      const captured: unknown[] = []
      const logLayer = Logger.layer([
        Logger.make((options) => {
          captured.push(options.message)
        }),
      ])

      yield* Effect.exit(
        pool
          .runWithFailover({
            integrationID: google,
            modelID: geminiFlash.id,
            run: () =>
              Effect.fail(
                new AIError({
                  reason: new AuthenticationError({ message: `Bad key Bearer ${secretA} & ${secretB}` }),
                }),
              ),
          })
          .pipe(Effect.provide(logLayer)),
      )

      const serialized = JSON.stringify(captured)
      expect(serialized).not.toContain(secretA)
      expect(serialized).not.toContain(secretB)
      expect(serialized).toContain("integration pool lease acquired")
      expect(serialized).toContain("integration pool failover evaluation")
      expect(serialized).toContain("credential:cred_")
      expect(serialized).toContain("activeInFlight")
      expect(serialized).toContain("cooldownRemainingMs")
    }),
  )

  itPool.live("classifies Google retry durations and scopes accurately and preserves healthy siblings on auth/quota", () =>
    Effect.gen(function* () {
      yield* setupGoogle
      const pool = yield* IntegrationPool.Service
      const acctA = yield* addGoogleAccount("Quota A", "AIzaQuotaA_11111111111111111111111")
      const acctB = yield* addGoogleAccount("Healthy B", "AIzaHealthyB_222222222222222222222")

      const parsedRate = pool.classifyError(
        new AIError({
          reason: new RateLimitError({
            message:
              "Rate limit exceeded for model gemini-3.8-flash (limit: 20 requests per day on Free Tier). Please retry in 13h59m51s or upgrade your tier at https://ai.dev/rate-limit.",
          }),
        }),
        undefined,
        geminiFlash.id,
      )
      expect(parsedRate.kind).toBe("rate_limit")
      expect(parsedRate.scopeType).toBe("model")
      expect(parsedRate.scopeKey).toBe("model:gemini-3.8-flash")
      expect(parsedRate.retryAfterMs).toBe((13 * 3600 + 59 * 60 + 51) * 1000)

      // Account-wide auth failure on A leaves B untouched and ready
      yield* pool.updateAccount(google, acctA, { priority: 10 })
      yield* pool.setStrategy({ integrationID: google, strategy: "priority" })
      const picked = yield* pool.runWithFailover({
        integrationID: google,
        modelID: geminiFlash.id,
        run: (lease) =>
          Effect.gen(function* () {
            if (lease!.accountKey === acctA) {
              return yield* new AIError({ reason: new AuthenticationError({ message: "API key invalid" }) })
            }
            return lease!.accountKey
          }),
      })
      expect(picked).toBe(acctB)

      const summary = yield* pool.get(google)
      expect(summary!.accounts.find((a) => a.accountKey === acctA)!.status).toBe("auth_error")
      expect(summary!.accounts.find((a) => a.accountKey === acctB)!.status).toBe("ready")

      // Pool reset clears scoped and account-level cooldowns/auth errors
      yield* pool.reset({ integrationID: google })
      const afterReset = yield* pool.get(google)
      expect(afterReset!.accounts.every((a) => a.status === "ready" && (a.scopedCooldowns ?? []).length === 0)).toBe(true)
    }),
  )

  itPool.live("records live Bus activity telemetry, automatic cooldown expiry events, and enforces safe reset policy", () =>
    Effect.gen(function* () {
      yield* setupGoogle
      const pool = yield* IntegrationPool.Service
      const bus = yield* Bus.Service
      const secretA = "AIzaTelemetrySecretA_111111111111111111"
      const secretB = "AIzaTelemetrySecretB_222222222222222222"
      const acctA = yield* addGoogleAccount("Telemetry A", secretA)
      const acctB = yield* addGoogleAccount("Telemetry B", secretB)

      const streamedEvents: Array<{ type: string; data: unknown }> = []
      const unsub = yield* bus.listen((ev) =>
        Effect.sync(() => {
          if (ev.type === "pool.activity" || ev.type === "pool.updated") {
            streamedEvents.push({ type: ev.type, data: ev.data })
          }
        }),
      )

      // 1) Normal failover from Account A (short 70ms rate limit) -> Account B success
      yield* pool.updateAccount(google, acctA, { priority: 10 })
      yield* pool.setStrategy({ integrationID: google, strategy: "priority" })
      const okAcct = yield* pool.runWithFailover({
        integrationID: google,
        modelID: geminiFlash.id,
        extractUsage: () => ({ inputTokens: 42, outputTokens: 17 }),
        run: (lease) =>
          Effect.gen(function* () {
            if (lease!.accountKey === acctA) {
              return yield* new AIError({
                reason: new RateLimitError({
                  message: `Rate limit for ${secretA} exceeded`,
                  retryAfterMs: 70,
                }),
              })
            }
            return lease!.accountKey
          }),
      })
      expect(okAcct).toBe(acctB)

      // Wait cleanly for automatic expiry timer to fire cooldown_cleared
      yield* Effect.sleep("140 millis")

      const activity = yield* pool.listActivity({ integrationID: google, limit: 100 })
      const kinds = activity.map((a) => a.kind)
      expect(kinds).toContain("request_acquired")
      expect(kinds).toContain("rate_limit")
      expect(kinds).toContain("cooldown_started")
      expect(kinds).toContain("retry")
      expect(kinds).toContain("rotation")
      expect(kinds).toContain("request_succeeded")
      expect(kinds).toContain("cooldown_cleared")

      const succeededEntry = activity.find((a) => a.kind === "request_succeeded")
      expect(succeededEntry?.inputTokens).toBe(42)
      expect(succeededEntry?.outputTokens).toBe(17)
      expect(succeededEntry?.maskedAccountID).toBeTruthy()
      const serialized = JSON.stringify(activity) + JSON.stringify(streamedEvents)
      expect(serialized).not.toContain(secretA)
      expect(serialized).not.toContain(secretB)

      // 2) Provider quota cooldown blocks resetSafe, while recoverable transient backoff clears cleanly
      const leaseQuota = Option.getOrThrow(yield* pool.acquire({ integrationID: google, modelID: gemmaModel.id }))
      yield* leaseQuota.releaseFailure({
        kind: "quota",
        retryAfterMs: 120_000,
        message: "Daily free quota exhausted for project",
      })

      const blockedRes = yield* pool.resetSafe({ integrationID: google, accountKey: leaseQuota.accountKey })
      expect(blockedRes.cleared).toHaveLength(0)
      expect(blockedRes.blocked).toHaveLength(1)
      expect(blockedRes.blocked[0]!.reason.toLowerCase()).toContain("quota")

      const otherKey = leaseQuota.accountKey === acctA ? acctB : acctA
      const clearRes = yield* pool.resetSafe({ integrationID: google, accountKey: otherKey })
      expect(clearRes.blocked).toHaveLength(0)
      expect(clearRes.cleared).toContain(otherKey)

      yield* unsub
    }),
  )
})

describe("SessionTitle multi-account failover credential isolation", () => {
  const capturedRequests: LLMRequest[] = []
  const compiledKeys: Array<string | undefined> = []
  let failFirst = true

  const titleClient = Layer.mock(LLMClient.Service)({
    stream: (request: LLMRequest) => {
      capturedRequests.push(request)
      return Effect.gen(function* () {
        const apiKey = yield* applyAuthHeaders({
          model: request.model,
          system: request.system,
          messages: request.messages,
          tools: request.tools,
        })
        compiledKeys.push(apiKey)
        if (failFirst) {
          failFirst = false
          return yield* new AIError({
            reason: new ProviderInternalError({ message: "gemini-3.8-flash is currently experiencing high demand" }),
          })
        }
        return [
          LLMEvent.textDelta({ id: "t1", text: "Multi-Account Title\n" }),
          LLMEvent.stepFinish({
            index: 0,
            reason: { normalized: "stop" },
            usage: { inputTokens: 10, outputTokens: 3 },
          }),
          LLMEvent.finish({ reason: { normalized: "stop" } }),
        ]
      }).pipe(Effect.map((events) => Stream.fromIterable(events)), Stream.unwrap)
    },
    generate: () => Effect.die("unused"),
  })

  const itTitle = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        Credential.node,
        Integration.node,
        IntegrationPool.node,
        ModelResolver.node,
        SessionProjector.node,
        SessionStore.node,
        SessionContext.node,
        SessionRunnerModel.node,
        Agent.node,
        PluginHooks.node,
        SessionTitle.node,
      ]),
      [
        llmClient.replace(titleClient),
        Provider.node.replace(mockProviderService),
        Model.node.replace(mockModelService),
        Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project-title-pool") })),
        PluginSupervisor.node.replace(Layer.empty),
      ],
    ),
  )

  itTitle.live("re-resolves credentials inside CurrentLease when SessionTitle fails over between Google accounts", () =>
    Effect.gen(function* () {
      capturedRequests.length = 0
      compiledKeys.length = 0
      failFirst = true

      yield* setupGoogle
      const titleKeyA = "AIzaTitleAccountA_1234567890abcdef"
      const titleKeyB = "AIzaTitleAccountB_fedcba0987654321"
      yield* addGoogleAccount("Title Google A", titleKeyA)
      yield* addGoogleAccount("Title Google B", titleKeyB)

      const { db } = yield* Database.Service
      const sessionID = Session.ID.make("ses_title_failover_google")
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project-title-pool"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: sessionID,
          directory: "/project-title-pool",
          model: { providerID: googleProviderID, id: geminiFlash.id },
          version: "test",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)

      const bus = yield* Bus.Service
      const msgID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.InboxEnqueued, {
        sessionID,
        inboxID: msgID,
        item: { type: "user", payload: { text: "Buat arsitektur server modular" }, delivery: "steer" },
      })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: msgID })

      const agents = yield* Agent.Service
      yield* agents.transform((editor) => {
        editor.update(Agent.ID.make("title"), (agent) => {
          agent.mode = "primary"
          agent.hidden = true
          agent.system = "Generate a concise title."
        })
      })

      const title = yield* SessionTitle.Service
      yield* title.generate(sessionID)

      expect(compiledKeys).toHaveLength(2)
      expect(new Set(compiledKeys)).toEqual(new Set([titleKeyA, titleKeyB]))
      const store = yield* SessionStore.Service
      expect((yield* store.get(sessionID))?.title).toBe("Multi-Account Title")
    }),
  )
})
