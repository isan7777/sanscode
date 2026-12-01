import { EOL } from "node:os"
import { Effect } from "effect"
import type {
  IntegrationInfo,
  IntegrationPoolAccountInfo,
  IntegrationPoolIntegrationSummary,
  IntegrationPoolOverview,
  OpenCodeClient,
} from "@opencode/client"
import { waitForPlugins } from "../../../services/plugin-startup"
import { loadIntegrations, location, request, resolveIntegration } from "../auth/shared"

export function formatDuration(ms: number) {
  if (ms <= 0) return "0s"
  if (ms < 1000) return `${Math.ceil(ms)}ms`
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? `${minutes}m${rem}s` : `${minutes}m`
}

export function resolveAccountKey(summary: IntegrationPoolIntegrationSummary, identifier: string): Effect.Effect<string, Error> {
  const trimmed = identifier.trim()
  const exactKey = summary.accounts.find((a) => a.accountKey === trimmed)
  if (exactKey) return Effect.succeed(exactKey.accountKey)

  const byCred = summary.accounts.find((a) => a.credentialID === trimmed || `credential:${a.credentialID}` === trimmed)
  if (byCred) return Effect.succeed(byCred.accountKey)

  const byEnv = summary.accounts.find((a) => a.envVar === trimmed || `env:${a.envVar}` === trimmed)
  if (byEnv) return Effect.succeed(byEnv.accountKey)

  const byLabel = summary.accounts.filter((a) => a.label.toLowerCase() === trimmed.toLowerCase())
  if (byLabel.length === 1) return Effect.succeed(byLabel[0]!.accountKey)
  if (byLabel.length > 1) {
    return Effect.fail(
      new Error(
        `Multiple accounts match label "${identifier}": ${byLabel.map((a) => a.accountKey).join(", ")}. Pass the accountKey or credential ID.`,
      ),
    )
  }

  return Effect.fail(
    new Error(`Account "${identifier}" was not found in integration "${summary.integrationID}".`),
  )
}

export const resolvePoolIntegration = Effect.fn("cli.pool.resolve-integration")(function* (
  client: OpenCodeClient,
  target: string,
) {
  const integrations = yield* loadIntegrations(client)
  return yield* resolveIntegration(integrations, target)
})

export const fetchPoolOverview = Effect.fn("cli.pool.overview")(function* (client: OpenCodeClient) {
  yield* waitForPlugins(client, location.directory)
  return yield* request((signal) => client.pool.status({ location }, { signal })).pipe(
    Effect.map((res) => res.data),
  )
})

export const fetchIntegrationPool = Effect.fn("cli.pool.get")(function* (
  client: OpenCodeClient,
  target: string,
) {
  const integrations = yield* loadIntegrations(client)
  const integration = yield* resolveIntegration(integrations, target)
  return yield* request((signal) => client.pool.get({ integrationID: integration.id, location }, { signal })).pipe(
    Effect.map((res) => res.data),
  )
})

function pad(text: string, width: number) {
  return text.length >= width ? text : text.padEnd(width)
}

function renderTable(headers: readonly string[], rows: ReadonlyArray<readonly string[]>) {
  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => (row[col] ?? "").length)),
  )
  const formatRow = (row: readonly string[]) =>
    row.map((cell, col) => pad(cell, widths[col]!)).join("  ")
  const divider = widths.map((w) => "-".repeat(w)).join("  ")
  return [formatRow(headers), divider, ...rows.map(formatRow)]
}

function accountRow(account: IntegrationPoolAccountInfo, now: number, detailed: boolean): string[] {
  const id = account.credentialID ?? account.envVar ?? account.accountKey
  const capacity = account.maxConcurrency === null ? `${account.inFlight}/unbounded` : `${account.inFlight}/${account.maxConcurrency}`
  const cooldown =
    account.cooldownUntil !== null && account.cooldownUntil > now
      ? `cooldown:${formatDuration(account.cooldownUntil - now)}`
      : ""
  const scoped = (account.scopedCooldowns ?? [])
    .filter((entry) => entry.cooldownUntil > now)
    .map((entry) => `scope[${entry.scopeKey}]=${formatDuration(entry.cooldownUntil - now)}`)
    .join(",")
  const rateLimit =
    account.rateLimitRemainingRequests !== null
      ? `rl_req:${account.rateLimitRemainingRequests}`
      : account.rateLimitRemainingTokens !== null
        ? `rl_tok:${account.rateLimitRemainingTokens}`
        : ""
  const errNote = account.lastErrorMessage ? `${account.lastErrorCode ?? "err"}: ${account.lastErrorMessage}` : ""
  const notes = [cooldown, scoped, rateLimit, errNote].filter(Boolean).join(" | ") || "-"

  if (!detailed) {
    return [
      id,
      account.label,
      account.authType ?? account.source,
      account.status,
      capacity,
      String(account.priority),
      String(account.weight),
      `${account.successfulRequests}/${account.failedRequests}/${account.rateLimitHits}`,
      notes,
    ]
  }

  return [
    account.accountKey,
    account.label,
    account.authType ?? account.source,
    account.status,
    capacity,
    String(account.activeSessions),
    `p=${account.priority},w=${account.weight}`,
    `ok=${account.successfulRequests},err=${account.failedRequests},429=${account.rateLimitHits}`,
    `tok=${account.totalInputTokens}+${account.totalOutputTokens}`,
    notes,
  ]
}

export function formatPoolSummary(summary: IntegrationPoolIntegrationSummary, detailed = false): string {
  const now = Date.now()
  const lines = [
    `${summary.name} (${summary.integrationID})  strategy=${summary.strategy}  accounts=${summary.availableAccounts}/${summary.totalAccounts} ready  inFlight=${summary.inFlightRequests}  queued=${summary.queuedRequests}  requests=${summary.totalRequests} (ok=${summary.successfulRequests}, err=${summary.failedRequests}, 429=${summary.rateLimitHits})`,
  ]
  if (summary.accounts.length === 0) {
    lines.push("  No accounts connected for this integration.")
    return lines.join(EOL)
  }
  const headers = detailed
    ? ["Account Key", "Label", "Auth", "Status", "Slots", "Sessions", "Policy", "Requests", "Tokens", "Health / Notes"]
    : ["Account", "Label", "Auth", "Status", "Concurrency", "Priority", "Weight", "Ok/Err/429", "Notes"]
  const rows = summary.accounts.map((a) => accountRow(a, now, detailed))
  lines.push(...renderTable(headers, rows).map((line) => `  ${line}`))
  return lines.join(EOL)
}

export function formatPoolOverview(overview: IntegrationPoolOverview, detailed = false): string {
  const header = [
    `SansCode Multi-Account Pool`,
    `  Default Strategy : ${overview.defaultStrategy}`,
    `  Integrations     : ${overview.totalIntegrations}`,
    `  Accounts Ready   : ${overview.availableAccounts}/${overview.totalAccounts}`,
    `  Active In-Flight : ${overview.inFlightRequests}`,
    `  Queued Waiting   : ${overview.queuedRequests}`,
  ]
  if (overview.pools.length === 0) {
    return [...header, "", "No integrations connected yet. Connect one with `sanscode integration connect`."].join(EOL)
  }
  const sections = overview.pools.map((summary) => formatPoolSummary(summary, detailed))
  return [...header, "", ...sections.flatMap((section) => [section, ""])].join(EOL).trimEnd()
}

export function formatIntegrationList(
  integrations: ReadonlyArray<IntegrationInfo>,
  overview: IntegrationPoolOverview,
  includeAll: boolean,
): string {
  const summaryByID = new Map(overview.pools.map((p) => [p.integrationID, p]))
  const rows: string[][] = []
  for (const integration of integrations) {
    const summary = summaryByID.get(integration.id)
    if (!summary || summary.accounts.length === 0) {
      if (!includeAll) continue
      const methods = integration.methods.map((m) => m.type).join(",") || "-"
      rows.push([integration.id, integration.name, "-", "unconnected", methods, "-"])
      continue
    }
    for (const acct of summary.accounts) {
      const cap = acct.maxConcurrency === null ? "unbounded" : String(acct.maxConcurrency)
      rows.push([
        integration.id,
        acct.label,
        acct.accountKey,
        acct.status,
        acct.authType ?? acct.source,
        `inFlight=${acct.inFlight}/${cap} p=${acct.priority} w=${acct.weight}`,
      ])
    }
  }

  if (rows.length === 0) {
    return "No accounts connected. Connect one with `sanscode integration connect <provider>` or pass `--all` to see supported providers."
  }

  const table = renderTable(["Integration", "Label", "Account Key", "Status", "Auth", "Pool Config"], rows)
  return table.join(EOL)
}
