export * as IntegrationPool from "./pool.js"

import { Clock, Context, Duration, Effect, Exit, Layer, Option } from "effect"
import type { RequestExecutor } from "@opencode/ai/route"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Integration } from "../integration.js"
import type { IntegrationConnection } from "./connection.js"
import { CurrentLease, type LeasedConnection } from "./lease-context.js"
import {
  IntegrationPoolState,
  PoolExhaustedError,
  type ClassifiedFailure,
  type CooldownScopeType,
  type FailureKind,
  type Lease,
  classifyError,
  connectionAccountKey,
  maskAccountKey,
  sanitizeMessage,
} from "./pool-state.js"
import type {
  AccountInfo,
  AccountPatch,
  ActivityEntry,
  IntegrationSummary,
  Overview,
  Strategy,
} from "@opencode/schema/integration-pool"
import type { Integration as IntegrationSchema } from "@opencode/schema/integration"

export {
  CurrentLease,
  PoolExhaustedError,
  classifyError,
  connectionAccountKey,
  maskAccountKey,
  sanitizeMessage,
  type ClassifiedFailure,
  type CooldownScopeType,
  type FailureKind,
  type Lease,
  type LeasedConnection,
}

export interface Interface {
  readonly acquire: (input: {
    readonly integrationID: IntegrationSchema.ID
    readonly sessionID?: string
    readonly modelID?: string
    readonly excludedAccountKeys?: ReadonlySet<string>
    readonly waitTimeoutMs?: number
  }) => Effect.Effect<Option.Option<Lease>, PoolExhaustedError>
  readonly runWithFailover: <A, E, R>(input: {
    readonly integrationID: IntegrationSchema.ID
    readonly sessionID?: string
    readonly modelID?: string
    readonly waitTimeoutMs?: number
    readonly maxSwitches?: number
    readonly retryOnCooldown?: boolean
    readonly extractUsage?: (result: A) => { readonly inputTokens?: number; readonly outputTokens?: number } | undefined
    readonly run: (lease: Lease | undefined) => Effect.Effect<A, E, R>
  }) => Effect.Effect<A, E | PoolExhaustedError, R>
  readonly withMiddleware: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly rateLimitMiddleware: RequestExecutor.HttpMiddleware
  readonly overview: () => Effect.Effect<Overview>
  readonly get: (integrationID: IntegrationSchema.ID) => Effect.Effect<IntegrationSummary | undefined>
  readonly updateAccount: (
    integrationID: IntegrationSchema.ID,
    accountKey: string,
    patch: AccountPatch,
  ) => Effect.Effect<AccountInfo | undefined>
  readonly reset: (input?: {
    readonly integrationID?: IntegrationSchema.ID
    readonly accountKey?: string
  }) => Effect.Effect<void>
  readonly resetSafe: (input?: {
    readonly integrationID?: IntegrationSchema.ID
    readonly accountKey?: string
  }) => Effect.Effect<{
    readonly cleared: ReadonlyArray<string>
    readonly blocked: ReadonlyArray<{ readonly accountKey: string; readonly label: string; readonly reason: string }>
  }>
  readonly listActivity: (filter?: {
    readonly integrationID?: IntegrationSchema.ID
    readonly accountKey?: string
    readonly limit?: number
    readonly since?: number
  }) => Effect.Effect<ReadonlyArray<ActivityEntry>>
  readonly setStrategy: (input: {
    readonly integrationID?: IntegrationSchema.ID
    readonly strategy: Strategy
  }) => Effect.Effect<void>
  readonly getStrategy: (integrationID?: IntegrationSchema.ID) => Effect.Effect<Strategy>
  readonly removeAccountState: (accountKey: string) => Effect.Effect<void>
  readonly recordRateLimitHeaders: (
    integrationID: IntegrationSchema.ID,
    accountKey: string,
    headers: unknown,
  ) => Effect.Effect<void>
  readonly hasHealthyAlternative: (
    integrationID: IntegrationSchema.ID,
    excludedAccountKeys: ReadonlySet<string>,
    modelID?: string,
  ) => Effect.Effect<{ readonly available: boolean; readonly nextCooldownMs?: number }>
  readonly countAccounts: (integrationID: IntegrationSchema.ID) => Effect.Effect<number>
  readonly peekPreferredConnection: (
    integrationID: IntegrationSchema.ID,
    modelID?: string,
  ) => Effect.Effect<IntegrationConnection.Info | undefined>
  readonly classifyError: (error: unknown, secrets?: ReadonlyArray<string>, modelID?: string) => ClassifiedFailure
  readonly sanitizeMessage: (message: string, secrets?: ReadonlyArray<string>) => string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/IntegrationPool") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const state = yield* IntegrationPoolState.Service
    const integrations = yield* Integration.Service

    const connectionsFor = (integrationID: IntegrationSchema.ID) =>
      integrations.connection.list
        ? integrations.connection.list(integrationID)
        : integrations.get(integrationID).pipe(Effect.map((info) => info?.connections ?? []))

    const acquire = (input: {
      readonly integrationID: IntegrationSchema.ID
      readonly sessionID?: string
      readonly modelID?: string
      readonly excludedAccountKeys?: ReadonlySet<string>
      readonly waitTimeoutMs?: number
    }) =>
      Effect.gen(function* () {
        const connections = yield* connectionsFor(input.integrationID)
        return yield* state.acquireFromConnections({
          ...input,
          connections,
          loadConnections: () => connectionsFor(input.integrationID),
        })
      })

    const countAccounts = (integrationID: IntegrationSchema.ID) =>
      connectionsFor(integrationID).pipe(Effect.map((list) => list.length))

    const hasHealthyAlternative = (
      integrationID: IntegrationSchema.ID,
      excludedAccountKeys: ReadonlySet<string>,
      modelID?: string,
    ) =>
      connectionsFor(integrationID).pipe(
        Effect.flatMap((connections) =>
          state.hasHealthyAlternativeForConnections(integrationID, connections, excludedAccountKeys, modelID),
        ),
      )

    const peekPreferredConnection = (integrationID: IntegrationSchema.ID, modelID?: string) =>
      connectionsFor(integrationID).pipe(
        Effect.flatMap((connections) => state.peekPreferredFromConnections(integrationID, connections, modelID)),
      )

    const runWithFailover = <A, E, R>(input: {
      readonly integrationID: IntegrationSchema.ID
      readonly sessionID?: string
      readonly modelID?: string
      readonly waitTimeoutMs?: number
      readonly maxSwitches?: number
      readonly retryOnCooldown?: boolean
      readonly extractUsage?: (result: A) => { readonly inputTokens?: number; readonly outputTokens?: number } | undefined
      readonly run: (lease: Lease | undefined) => Effect.Effect<A, E, R>
    }): Effect.Effect<A, E | PoolExhaustedError, R> =>
      Effect.gen(function* () {
        const excluded = new Set<string>()
        let switches = 0
        let cooldownWaits = 0

        while (true) {
          const total = yield* countAccounts(input.integrationID)
          const maxSwitches = Math.max(0, (input.maxSwitches ?? Math.max(1, total)) - 1)
          const acquireExit = yield* Effect.exit(
            acquire({
              integrationID: input.integrationID,
              sessionID: input.sessionID,
              modelID: input.modelID,
              excludedAccountKeys: excluded,
              waitTimeoutMs: input.waitTimeoutMs,
            }),
          )

          if (Exit.isFailure(acquireExit)) {
            const err = Option.getOrUndefined(Exit.findErrorOption(acquireExit))
            if (
              err instanceof PoolExhaustedError &&
              input.retryOnCooldown &&
              err.reason === "cooldown" &&
              err.retryAfterMs !== undefined &&
              err.retryAfterMs <= 15_000 &&
              cooldownWaits < 2
            ) {
              cooldownWaits += 1
              excluded.clear()
              yield* Effect.logInfo("integration pool waiting for short cooldown", {
                integrationID: input.integrationID,
                modelID: input.modelID,
                cooldownWaitAttempt: cooldownWaits,
                retryAfterMs: err.retryAfterMs,
              })
              yield* Effect.sleep(Duration.millis(Math.max(100, err.retryAfterMs)))
              continue
            }
            return yield* Effect.failCause(acquireExit.cause)
          }

          const leasedOpt = acquireExit.value
          if (Option.isNone(leasedOpt)) {
            return yield* input.run(undefined)
          }

          const lease = leasedOpt.value
          const exec = state.withMiddleware(input.run(lease)).pipe(Effect.provideService(CurrentLease, lease.ref))
          const exit = yield* Effect.uninterruptibleMask((restore) =>
            Effect.exit(restore(exec)).pipe(Effect.onInterrupt(() => lease.releaseNeutral())),
          )

          if (Exit.isSuccess(exit)) {
            yield* lease.releaseSuccess(input.extractUsage?.(exit.value))
            return exit.value
          }

          const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
          if (failure === undefined) {
            yield* lease.releaseNeutral()
            return yield* Effect.failCause(exit.cause)
          }

          const secrets = yield* state.secretsForConnection(lease.connection)
          const classified = state.classifyError(failure, secrets, yield* Clock.currentTimeMillis, input.modelID)
          if (classified.kind === "non_account") {
            yield* lease.releaseNeutral()
            return yield* Effect.fail(failure)
          }

          yield* lease.releaseFailure(classified)
          excluded.add(lease.accountKey)

          const alt = yield* hasHealthyAlternative(input.integrationID, excluded, input.modelID)
          yield* Effect.logWarning("integration pool failover evaluation", {
            integrationID: input.integrationID,
            modelID: input.modelID,
            fromAccount: maskAccountKey(lease.accountKey),
            failureKind: classified.kind,
            scopeType: classified.scopeType,
            scopeKey: classified.scopeKey,
            retryAfterMs: classified.retryAfterMs,
            alternativeAvailable: alt.available,
            nextCooldownMs: alt.nextCooldownMs,
            switchesUsed: switches,
            maxSwitches,
          })

          if (switches < maxSwitches) {
            if (alt.available) {
              switches += 1
              yield* state.recordRetry({
                integrationID: input.integrationID,
                fromAccountKey: lease.accountKey,
                label: lease.connection.type === "credential" ? lease.connection.label : lease.connection.name,
                modelID: input.modelID,
                attempt: switches,
                reason: classified.message,
                retryAfterMs: classified.retryAfterMs,
              })
              continue
            }
            if (
              input.retryOnCooldown &&
              classified.kind !== "auth" &&
              alt.nextCooldownMs !== undefined &&
              cooldownWaits < 2 &&
              alt.nextCooldownMs <= 30_000
            ) {
              cooldownWaits += 1
              excluded.clear()
              yield* state.recordRetry({
                integrationID: input.integrationID,
                fromAccountKey: lease.accountKey,
                label: lease.connection.type === "credential" ? lease.connection.label : lease.connection.name,
                modelID: input.modelID,
                attempt: switches + cooldownWaits,
                reason: classified.message,
                retryAfterMs: alt.nextCooldownMs,
              })
              yield* Effect.sleep(Duration.millis(Math.max(100, alt.nextCooldownMs)))
              continue
            }
          }
          return yield* Effect.fail(failure)
        }
      })

    const get = (integrationID: IntegrationSchema.ID) =>
      Effect.gen(function* () {
        const info = yield* integrations.get(integrationID)
        if (!info) return undefined
        return yield* state.summaryForIntegration({
          id: info.id,
          name: info.name,
          connections: info.connections,
        })
      })

    const overview = () =>
      integrations.list().pipe(
        Effect.flatMap((list) =>
          state.overviewFromIntegrations(
            list.map((item) => ({
              id: item.id,
              name: item.name,
              connections: item.connections,
            })),
          ),
        ),
      )

    const updateAccount = (integrationID: IntegrationSchema.ID, accountKey: string, patch: AccountPatch) =>
      Effect.gen(function* () {
        const info = yield* integrations.get(integrationID)
        if (!info) return undefined
        return yield* state.updateAccountFromConnections(
          { id: info.id, name: info.name, connections: info.connections },
          accountKey,
          patch,
        )
      })

    const resetSafe = (input?: {
      readonly integrationID?: IntegrationSchema.ID
      readonly accountKey?: string
    }) =>
      integrations.list().pipe(
        Effect.flatMap((list) =>
          state.resetSafe(
            list.map((item) => ({
              id: item.id,
              name: item.name,
              connections: item.connections,
            })),
            input,
          ),
        ),
      )

    return Service.of({
      acquire,
      runWithFailover,
      withMiddleware: state.withMiddleware,
      rateLimitMiddleware: state.rateLimitMiddleware,
      overview,
      get,
      updateAccount,
      reset: state.reset,
      resetSafe,
      listActivity: state.listActivity,
      setStrategy: state.setStrategy,
      getStrategy: state.getStrategy,
      removeAccountState: state.removeAccountState,
      recordRateLimitHeaders: state.recordRateLimitHeaders,
      hasHealthyAlternative,
      countAccounts,
      peekPreferredConnection,
      classifyError: (error, secrets, modelID) => state.classifyError(error, secrets, Date.now(), modelID),
      sanitizeMessage: state.sanitizeMessage,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [IntegrationPoolState.node, Integration.node],
})
