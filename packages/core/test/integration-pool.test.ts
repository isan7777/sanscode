import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Layer, Option, Ref, Semaphore } from "effect"
import {
  AIError,
  AuthenticationError,
  HttpRateLimitDetails,
  InvalidRequestError,
  QuotaExceededError,
  RateLimitError,
} from "@opencode/ai/effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { IntegrationPool } from "@opencode/core/integration/pool"
import { IntegrationPoolState } from "@opencode/core/integration/pool-state"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Credential as CredentialSchema } from "@opencode/schema/credential"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { withEnv } from "./fixture/env"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const openai = Integration.ID.make("openai")
const loc = location({ directory: AbsolutePath.make("/pool-test-project") })

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([IntegrationPoolState.node, IntegrationPool.node, Integration.node, Credential.node, Bus.node, KV.node]),
    [Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(loc)))],
  ),
)

const setupOpenAI = Effect.fnUntraced(function* () {
  const integrations = yield* Integration.Service
  yield* integrations.transform((editor) => {
    editor.update(openai, (draft) => {
      draft.name = "OpenAI"
    })
    editor.method.update({
      integrationID: openai,
      method: { type: "key", label: "API Key" },
    })
    editor.method.update({
      integrationID: openai,
      method: { type: "env", names: ["OPENAI_API_KEY"] },
    })
  })
})

const addKeyAccount = Effect.fnUntraced(function* (label: string, key: string) {
  const credentials = yield* Credential.Service
  const created = yield* credentials.create({
    integrationID: openai,
    label,
    value: CredentialSchema.Key.make({ type: "key", key }),
  })
  return `credential:${created.id}`
})

describe("IntegrationPool", () => {
  it.live("supports unlimited accounts without an arbitrary cap", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service

      for (let i = 1; i <= 15; i++) {
        yield* addKeyAccount(`Account ${i}`, `sk-unlimited-${i}`)
      }

      const summary = yield* pool.get(openai)
      expect(summary).toBeDefined()
      expect(summary!.totalAccounts).toBe(15)
      expect(summary!.enabledAccounts).toBe(15)
      expect(summary!.availableAccounts).toBe(15)
      expect(summary!.accounts).toHaveLength(15)

      const overview = yield* pool.overview()
      expect(overview.totalAccounts).toBe(15)
      expect(overview.availableAccounts).toBe(15)
    }),
  )

  it.live("executes concurrent requests simultaneously across distinct isolated accounts", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const integrations = yield* Integration.Service

      const keyByAccount = new Map<string, string>()
      for (let i = 1; i <= 4; i++) {
        const secret = `sk-parallel-secret-${i}`
        const accountKey = yield* addKeyAccount(`Worker ${i}`, secret)
        keyByAccount.set(accountKey, secret)
      }

      const enteredCount = yield* Ref.make(0)
      const allEntered = yield* Deferred.make<void>()
      const peakInFlight = yield* Ref.make(0)

      const results = yield* Effect.all(
        [1, 2, 3, 4].map((idx) =>
          pool.runWithFailover({
            integrationID: openai,
            sessionID: `ses_parallel_${idx}`,
            run: (lease) =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(enteredCount, (n) => n + 1)
                const snapshot = yield* pool.get(openai)
                yield* Ref.update(peakInFlight, (prev) => Math.max(prev, snapshot?.inFlightRequests ?? 0))

                const activeConn = yield* integrations.connection.active(openai)
                const resolved = activeConn ? yield* integrations.connection.resolve(activeConn) : undefined
                const secret = resolved?.type === "key" ? resolved.key : undefined

                if (count === 4) {
                  Deferred.doneUnsafe(allEntered, Exit.void)
                } else {
                  yield* Deferred.await(allEntered)
                }

                return {
                  accountKey: lease!.accountKey,
                  secret,
                }
              }),
          }),
        ),
        { concurrency: "unbounded" },
      )

      expect(results).toHaveLength(4)
      expect(new Set(results.map((r) => r.accountKey)).size).toBe(4)
      for (const res of results) {
        expect(res.secret).toBe(keyByAccount.get(res.accountKey))
      }
      expect(yield* Ref.get(peakInFlight)).toBeGreaterThanOrEqual(4)

      const after = yield* pool.get(openai)
      expect(after!.inFlightRequests).toBe(0)
      expect(after!.successfulRequests).toBe(4)
    }),
  )

  it.live("enforces per-account maxConcurrency and queues overflow cleanly until slots free", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const a1 = yield* addKeyAccount("Slot 1", "sk-slot-1")
      const a2 = yield* addKeyAccount("Slot 2", "sk-slot-2")

      yield* pool.updateAccount(openai, a1, { maxConcurrency: 1 })
      yield* pool.updateAccount(openai, a2, { maxConcurrency: 1 })

      const active = yield* Ref.make(0)
      const peak = yield* Ref.make(0)
      const sem = Semaphore.makeUnsafe(2)

      const results = yield* Effect.all(
        [1, 2, 3, 4].map((i) =>
          pool.runWithFailover({
            integrationID: openai,
            waitTimeoutMs: 5_000,
            run: (lease) =>
              Effect.gen(function* () {
                const nowActive = yield* Ref.updateAndGet(active, (n) => n + 1)
                yield* Ref.update(peak, (p) => Math.max(p, nowActive))
                yield* Effect.sleep("25 millis")
                yield* Ref.update(active, (n) => n - 1)
                expect(sem).toBeDefined()
                return `${i}:${lease!.accountKey}`
              }),
          }),
        ),
        { concurrency: "unbounded" },
      )

      expect(results).toHaveLength(4)
      expect(yield* Ref.get(peak)).toBeLessThanOrEqual(2)
      const summary = yield* pool.get(openai)
      expect(summary!.inFlightRequests).toBe(0)
      expect(summary!.queuedRequests).toBe(0)
      expect(summary!.totalRequests).toBe(4)
    }),
  )

  it.live("automatically fails over immediately on 429, 401, 402, 500 and redacts secrets", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const badSecret = "sk-bad-secret-value-99999"
      const a1 = yield* addKeyAccount("RateLimited", "sk-rate-limited-111")
      const a2 = yield* addKeyAccount("BadAuth", badSecret)
      const a3 = yield* addKeyAccount("QuotaOut", "sk-quota-out-333")
      const a4 = yield* addKeyAccount("Healthy", "sk-healthy-444")

      yield* pool.updateAccount(openai, a1, { priority: 100 })
      yield* pool.updateAccount(openai, a2, { priority: 90 })
      yield* pool.updateAccount(openai, a3, { priority: 80 })
      yield* pool.updateAccount(openai, a4, { priority: 10 })
      yield* pool.setStrategy({ integrationID: openai, strategy: "priority" })

      const attempted: string[] = []
      const winner = yield* pool.runWithFailover({
        integrationID: openai,
        run: (lease) =>
          Effect.gen(function* () {
            attempted.push(lease!.accountKey)
            if (lease!.accountKey === a1) {
              return yield* new AIError({
                reason: new RateLimitError({
                  message: "Too many requests",
                  retryAfterMs: 30_000,
                  rateLimit: new HttpRateLimitDetails({ remaining: { requests: "0" } }),
                }),
              })
            }
            if (lease!.accountKey === a2) {
              return yield* new AIError({
                reason: new AuthenticationError({
                  message: `Invalid API key Bearer ${badSecret} provided`,
                }),
              })
            }
            if (lease!.accountKey === a3) {
              return yield* new AIError({
                reason: new QuotaExceededError({
                  message: "Billing quota exceeded",
                }),
              })
            }
            return lease!.accountKey
          }),
      })

      expect(winner).toBe(a4)
      expect(attempted).toEqual([a1, a2, a3, a4])

      const summary = yield* pool.get(openai)
      const byKey = new Map(summary!.accounts.map((a) => [a.accountKey, a]))
      expect(byKey.get(a1)!.status).toBe("rate_limited")
      expect(byKey.get(a1)!.rateLimitHits).toBe(1)
      expect(byKey.get(a2)!.status).toBe("auth_error")
      expect(byKey.get(a2)!.lastErrorMessage).not.toContain(badSecret)
      expect(byKey.get(a2)!.lastErrorMessage).toContain("[REDACTED]")
      expect(byKey.get(a3)!.status).toBe("quota_exceeded")
      expect(byKey.get(a4)!.status).toBe("ready")
      expect(byKey.get(a4)!.successfulRequests).toBe(1)
    }),
  )

  it.live("does not penalize accounts on non-account InvalidRequest or ContentPolicy errors", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const a1 = yield* addKeyAccount("Primary", "sk-primary-1")
      const a2 = yield* addKeyAccount("Secondary", "sk-secondary-2")
      yield* pool.updateAccount(openai, a1, { priority: 50 })
      yield* pool.updateAccount(openai, a2, { priority: 10 })
      yield* pool.setStrategy({ integrationID: openai, strategy: "priority" })

      const attempted: string[] = []
      const exit = yield* Effect.exit(
        pool.runWithFailover({
          integrationID: openai,
          run: (lease) => {
            attempted.push(lease!.accountKey)
            return Effect.fail(
              new AIError({
                reason: new InvalidRequestError({ message: "Malformed schema parameter" }),
              }),
            )
          },
        }),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      expect(attempted).toEqual([a1])
      const summary = yield* pool.get(openai)
      const acct1 = summary!.accounts.find((a) => a.accountKey === a1)!
      expect(acct1.status).toBe("ready")
      expect(acct1.failedRequests).toBe(0)
      expect(acct1.consecutiveFailures).toBe(0)
    }),
  )

  it.live("routes around low rate-limit headroom and supports round_robin, enable/disable, and reset", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const a1 = yield* addKeyAccount("RR-1", "sk-rr-1")
      const a2 = yield* addKeyAccount("RR-2", "sk-rr-2")
      const a3 = yield* addKeyAccount("RR-3", "sk-rr-3")

      // Test round-robin sequence across 3 accounts
      yield* pool.setStrategy({ integrationID: openai, strategy: "round_robin" })
      const rrPicks: string[] = []
      for (let i = 0; i < 6; i++) {
        const opt = yield* pool.acquire({ integrationID: openai })
        const lease = Option.getOrThrow(opt)
        rrPicks.push(lease.accountKey)
        yield* lease.releaseSuccess()
      }
      expect(new Set(rrPicks.slice(0, 3))).toEqual(new Set([a1, a2, a3]))
      expect(rrPicks.slice(3, 6)).toEqual(rrPicks.slice(0, 3))

      // Test disabling an account
      yield* pool.updateAccount(openai, a2, { enabled: false })
      const nextDisabledPicks: string[] = []
      for (let i = 0; i < 4; i++) {
        const lease = Option.getOrThrow(yield* pool.acquire({ integrationID: openai }))
        nextDisabledPicks.push(lease.accountKey)
        yield* lease.releaseSuccess()
      }
      expect(nextDisabledPicks).not.toContain(a2)

      // Test rate-limit header awareness in least_loaded strategy
      yield* pool.updateAccount(openai, a2, { enabled: true })
      yield* pool.setStrategy({ integrationID: openai, strategy: "least_loaded" })
      yield* pool.recordRateLimitHeaders(openai, a1, {
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-reset-requests": "60s",
      })
      yield* pool.recordRateLimitHeaders(openai, a2, {
        "x-ratelimit-remaining-requests": "10",
        "x-ratelimit-reset-requests": "60s",
      })
      yield* pool.recordRateLimitHeaders(openai, a3, {
        "x-ratelimit-remaining-requests": "500",
        "x-ratelimit-reset-requests": "60s",
      })

      const pickedHeadroom = Option.getOrThrow(yield* pool.acquire({ integrationID: openai }))
      expect(pickedHeadroom.accountKey).toBe(a3)
      yield* pickedHeadroom.releaseSuccess()

      // Test credential re-auth clearing auth_error & manual reset
      const failOpt = yield* pool.acquire({ integrationID: openai })
      const failLease = Option.getOrThrow(failOpt)
      yield* failLease.releaseFailure({ kind: "internal", status: 500, retryAfterMs: 60_000, message: "Server down" })
      expect((yield* pool.get(openai))!.cooldownAccounts).toBeGreaterThanOrEqual(1)
      yield* pool.reset({ integrationID: openai })
      expect((yield* pool.get(openai))!.cooldownAccounts).toBe(0)
    }),
  )

  it.live("auto-clears auth_error when credential is updated and cleans state when removed", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const credentials = yield* Credential.Service
      const created = yield* credentials.create({
        integrationID: openai,
        label: "OAuth Or Key",
        value: CredentialSchema.Key.make({ type: "key", key: "sk-initial-key" }),
      })
      const accountKey = `credential:${created.id}`
      const lease = Option.getOrThrow(yield* pool.acquire({ integrationID: openai }))
      yield* lease.releaseFailure({ kind: "auth", status: 401, message: "Expired" })

      expect((yield* pool.get(openai))!.accounts[0]!.status).toBe("auth_error")

      // Updating credential should clear auth_error via Bus projection
      yield* credentials.update(created.id, {
        value: CredentialSchema.Key.make({ type: "key", key: "sk-refreshed-key" }),
      })
      expect((yield* pool.get(openai))!.accounts[0]!.status).toBe("ready")

      // Removing credential should remove from pool list
      yield* credentials.remove(created.id)
      const afterRemove = yield* pool.get(openai)
      expect(afterRemove!.accounts.find((a) => a.accountKey === accountKey)).toBeUndefined()
    }),
  )

  it.live("supports env accounts alongside stored credential accounts in the same pool", () =>
    withEnv({ OPENAI_API_KEY: "sk-from-env-999" }, () =>
      Effect.gen(function* () {
        yield* setupOpenAI()
        const pool = yield* IntegrationPool.Service
        const credKey = yield* addKeyAccount("Stored Key", "sk-stored-111")

        const summary = yield* pool.get(openai)
        expect(summary!.totalAccounts).toBe(2)
        expect(summary!.accounts.some((a) => a.source === "env" && a.envVar === "OPENAI_API_KEY")).toBe(true)
        expect(summary!.accounts.some((a) => a.source === "credential" && a.accountKey === credKey)).toBe(true)
      }),
    ),
  )

  it.live("does not lock out fresh requests on a single-account pool after quota cooldown", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const onlyAccount = yield* addKeyAccount("Single Account", "sk-single-account-111")

      // First turn hits a long QuotaExceeded failure.
      const firstExit = yield* Effect.exit(
        pool.runWithFailover({
          integrationID: openai,
          run: () =>
            Effect.fail(
              new AIError({
                reason: new QuotaExceededError({
                  message: "Free usage limit reached on model X.",
                  retryAfterMs: 3_600_000,
                }),
              }),
            ),
        }),
      )
      expect(Exit.isFailure(firstExit)).toBe(true)
      const statusBefore = yield* pool.get(openai)
      expect(statusBefore!.accounts[0]!.status).toBe("quota_exceeded")
      expect(statusBefore!.accounts[0]!.lastErrorMessage).toContain("Free usage limit reached")

      // A subsequent turn (e.g. after switching model or upgrading) must not be blocked locally
      // by "cooling down" when only one enabled account exists.
      const secondResult = yield* pool.runWithFailover({
        integrationID: openai,
        run: (lease) => Effect.succeed(lease!.accountKey),
      })
      expect(secondResult).toBe(onlyAccount)
      const statusAfter = yield* pool.get(openai)
      expect(statusAfter!.accounts[0]!.status).toBe("ready")
    }),
  )

  it.live("surfaces last error and cooldown wait details when all multi-account entries are exhausted", () =>
    Effect.gen(function* () {
      yield* setupOpenAI()
      const pool = yield* IntegrationPool.Service
      const secretA = "sk-exhausted-secret-aaaa"
      const a1 = yield* addKeyAccount("Acct A", secretA)
      const a2 = yield* addKeyAccount("Acct B", "sk-exhausted-secret-bbbb")

      const l1 = Option.getOrThrow(yield* pool.acquire({ integrationID: openai }))
      yield* l1.releaseFailure({
        kind: "quota",
        status: 402,
        retryAfterMs: 120_000,
        message: `Quota exhausted for Bearer ${secretA}`,
      })
      const l2 = Option.getOrThrow(yield* pool.acquire({ integrationID: openai }))
      yield* l2.releaseFailure({
        kind: "rate_limit",
        status: 429,
        retryAfterMs: 90_000,
        message: "Rate limit reached for Acct B",
      })
      expect(new Set([l1.accountKey, l2.accountKey])).toEqual(new Set([a1, a2]))

      const exit = yield* Effect.exit(pool.acquire({ integrationID: openai }))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const msg = String(exit.cause)
        expect(msg).toContain("cooling down")
        expect(msg).toContain("Last error:")
        expect(msg).toContain("retry in")
        expect(msg).not.toContain(secretA)
      }
    }),
  )
})
