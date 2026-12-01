import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import type { IntegrationInfo, IntegrationPoolAccountInfo, IntegrationPoolOverview } from "@opencode/client"
import { OPENCODE_VERSION } from "../src/version"
import {
  formatIntegrationList,
  formatPoolOverview,
  formatPoolSummary,
  resolveAccountKey,
} from "../src/commands/handlers/integration/common"
import { isolatedEnv, transpilerCache } from "./fixture/environment"

function sampleAccount(overrides: Partial<IntegrationPoolAccountInfo> = {}): IntegrationPoolAccountInfo {
  return {
    accountKey: "credential:cred_alpha",
    integrationID: "openai",
    source: "credential",
    credentialID: "cred_alpha",
    envVar: null,
    label: "Work-Alpha",
    methodID: "key",
    authType: "key",
    enabled: true,
    priority: 5,
    weight: 2,
    maxConcurrency: 4,
    inFlight: 1,
    queued: 0,
    activeSessions: 1,
    status: "ready",
    cooldownUntil: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    consecutiveFailures: 0,
    totalRequests: 10,
    successfulRequests: 10,
    failedRequests: 0,
    rateLimitHits: 0,
    totalInputTokens: 1200,
    totalOutputTokens: 340,
    lastUsedAt: null,
    rateLimitRemainingRequests: 50,
    rateLimitRemainingTokens: 25000,
    rateLimitResetAt: null,
    ...overrides,
  }
}

function sampleOverview(accounts: IntegrationPoolAccountInfo[] = [sampleAccount()]): IntegrationPoolOverview {
  return {
    defaultStrategy: "least_loaded",
    totalIntegrations: accounts.length > 0 ? 1 : 0,
    totalAccounts: accounts.length,
    availableAccounts: accounts.filter((a) => a.status === "ready").length,
    inFlightRequests: accounts.reduce((sum, a) => sum + a.inFlight, 0),
    queuedRequests: 0,
    pools:
      accounts.length > 0
        ? [
            {
              integrationID: "openai",
              name: "OpenAI",
              strategy: "least_loaded",
              totalAccounts: accounts.length,
              enabledAccounts: accounts.filter((a) => a.enabled).length,
              availableAccounts: accounts.filter((a) => a.status === "ready").length,
              busyAccounts: 0,
              cooldownAccounts: 0,
              errorAccounts: 0,
              inFlightRequests: accounts.reduce((sum, a) => sum + a.inFlight, 0),
              queuedRequests: 0,
              totalRequests: accounts.reduce((sum, a) => sum + a.totalRequests, 0),
              successfulRequests: accounts.reduce((sum, a) => sum + a.successfulRequests, 0),
              failedRequests: accounts.reduce((sum, a) => sum + a.failedRequests, 0),
              rateLimitHits: accounts.reduce((sum, a) => sum + a.rateLimitHits, 0),
              accounts,
            },
          ]
        : [],
  }
}

async function cli(args: string[], env?: Record<string, string | undefined>) {
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: env ?? { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

function located<T>(data: T) {
  return {
    location: {
      directory: process.cwd(),
      project: { id: "project", directory: process.cwd(), canonical: process.cwd() },
    },
    data,
  }
}

function createMockPoolServer() {
  let strategy = "least_loaded"
  let account = sampleAccount()
  const integrations: IntegrationInfo[] = [
    {
      id: "openai",
      name: "OpenAI",
      methods: [{ type: "key", label: "API Key" }],
      connections: [{ type: "credential", method: "key", id: "cred_alpha", label: "Work-Alpha" }],
    },
  ]

  return Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") {
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp" } })
      }
      if (url.pathname === "/api/plugin") {
        return Response.json(located([{ name: "builtin" }]))
      }
      if (url.pathname === "/api/integration") {
        return Response.json(located(integrations))
      }
      if (url.pathname === "/api/pool") {
        const ov = sampleOverview([account])
        return Response.json(
          located({
            ...ov,
            defaultStrategy: strategy,
            pools: ov.pools.map((p) => ({ ...p, strategy })),
          }),
        )
      }
      if (url.pathname === "/api/pool/openai") {
        const ov = sampleOverview([account])
        return Response.json(located({ ...ov.pools[0]!, strategy }))
      }
      if (url.pathname === "/api/pool/openai/account" && request.method === "PATCH") {
        const body = (await request.json()) as Record<string, unknown>
        if (typeof body.enabled === "boolean") {
          account = {
            ...account,
            enabled: body.enabled,
            status: body.enabled ? "ready" : "disabled",
          }
        }
        if (typeof body.priority === "number") account = { ...account, priority: body.priority }
        if (typeof body.weight === "number") account = { ...account, weight: body.weight }
        if (body.maxConcurrency !== undefined) {
          account = { ...account, maxConcurrency: body.maxConcurrency as number | null }
        }
        return Response.json(located(account))
      }
      if (url.pathname === "/api/pool/strategy" && request.method === "POST") {
        const body = (await request.json()) as { strategy: string }
        strategy = body.strategy
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/pool/reset" && request.method === "POST") {
        account = { ...account, consecutiveFailures: 0, rateLimitHits: 0, cooldownUntil: null }
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/credential/cred_alpha" && request.method === "DELETE") {
        integrations[0] = { ...integrations[0]!, connections: [] }
        return new Response(null, { status: 204 })
      }
      return new Response("Not found", { status: 404 })
    },
  })
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") })
  const port = probe.port!
  await probe.stop(true)
  return port
}

describe("integration and pool CLI", () => {
  test("registers sanscode integration and pool help commands", async () => {
    const [root, integ, connect, config, pool] = await Promise.all([
      cli(["--help"]),
      cli(["integration", "--help"]),
      cli(["integration", "connect", "--help"]),
      cli(["integration", "config", "--help"]),
      cli(["pool", "--help"]),
    ])

    expect(root.exitCode).toBe(0)
    expect(root.stdout).toContain("sanscode")
    expect(root.stdout).toContain("integration")
    expect(root.stdout).toContain("pool")

    expect(integ.exitCode).toBe(0)
    expect(integ.stdout).toContain("sanscode integration")
    for (const sub of ["connect", "list", "pool", "remove", "status", "enable", "disable", "config"]) {
      expect(integ.stdout).toContain(sub)
    }

    expect(connect.exitCode).toBe(0)
    expect(connect.stdout).toContain("--api-key")
    expect(connect.stdout).toContain("--label")

    expect(config.exitCode).toBe(0)
    expect(config.stdout).toContain("--priority")
    expect(config.stdout).toContain("--weight")
    expect(config.stdout).toContain("--max-concurrency")
    expect(config.stdout).toContain("--unlimited")
    expect(config.stdout).toContain("--reset-health")

    expect(pool.exitCode).toBe(0)
    for (const sub of ["status", "strategy", "reset"]) {
      expect(pool.stdout).toContain(sub)
    }
  })

  test("formats tables cleanly and resolves accounts without ambiguity", async () => {
    const overview = sampleOverview([
      sampleAccount(),
      sampleAccount({
        accountKey: "env:OPENAI_API_KEY",
        source: "env",
        credentialID: null,
        envVar: "OPENAI_API_KEY",
        label: "OPENAI_API_KEY (env)",
        authType: "env",
        inFlight: 0,
      }),
    ])
    const integrations: IntegrationInfo[] = [
      { id: "openai", name: "OpenAI", methods: [{ type: "key", label: "API Key" }], connections: [] },
      { id: "anthropic", name: "Anthropic", methods: [{ type: "key", label: "API Key" }], connections: [] },
    ]

    const listText = formatIntegrationList(integrations, overview, false)
    expect(listText).toContain("Work-Alpha")
    expect(listText).not.toContain("anthropic")

    const listAllText = formatIntegrationList(integrations, overview, true)
    expect(listAllText).toContain("unconnected")
    expect(listAllText).toContain("anthropic")

    const poolText = formatPoolOverview(overview, true)
    expect(poolText).toContain("SansCode Multi-Account Pool")
    expect(poolText).toContain("Work-Alpha")
    expect(poolText).toContain("OPENAI_API_KEY")

    const summaryText = formatPoolSummary(overview.pools[0]!, false)
    expect(summaryText).toContain("strategy=least_loaded")

    const byLabel = await Effect.runPromise(resolveAccountKey(overview.pools[0]!, "work-alpha"))
    expect(byLabel).toBe("credential:cred_alpha")

    const byEnv = await Effect.runPromise(resolveAccountKey(overview.pools[0]!, "OPENAI_API_KEY"))
    expect(byEnv).toBe("env:OPENAI_API_KEY")
  })

  test("executes integration list, pool, disable, and config CLI commands", async () => {
    using server = createMockPoolServer()
    const url = server.url.toString()

    const [listRes, poolRes] = await Promise.all([
      cli(["integration", "list", "--json", "--server", url]),
      cli(["integration", "pool", "openai", "--server", url]),
    ])
    expect({ exitCode: listRes.exitCode, stderr: listRes.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(JSON.parse(listRes.stdout)).toHaveLength(1)
    expect(poolRes.exitCode).toBe(0)
    expect(poolRes.stdout).toContain("Work-Alpha")

    const disableRes = await cli(["integration", "disable", "openai", "Work-Alpha", "--server", url])
    expect(disableRes.exitCode).toBe(0)
    expect(disableRes.stdout).toContain("enabled=false")

    const [configRes, badConfig] = await Promise.all([
      cli([
        "integration",
        "config",
        "openai",
        "Work-Alpha",
        "--enable",
        "--priority",
        "12",
        "--weight",
        "4",
        "--unlimited",
        "--server",
        url,
      ]),
      cli([
        "integration",
        "config",
        "openai",
        "Work-Alpha",
        "--max-concurrency",
        "2",
        "--unlimited",
        "--server",
        url,
      ]),
    ])
    expect(configRes.exitCode).toBe(0)
    expect(configRes.stdout).toContain("enabled=true, priority=12, weight=4, maxConcurrency=unbounded")
    expect(badConfig.exitCode).toBe(1)
  })

  test("executes pool strategy, status, and reset CLI commands", async () => {
    using server = createMockPoolServer()
    const url = server.url.toString()

    const stratRes = await cli(["pool", "strategy", "openai", "round_robin", "--server", url])
    expect(stratRes.exitCode).toBe(0)
    expect(stratRes.stdout).toContain("round_robin")

    const [statusRes, resetRes] = await Promise.all([
      cli(["pool", "status", "--json", "--server", url]),
      cli(["pool", "reset", "openai", "--account", "Work-Alpha", "--server", url]),
    ])
    expect(statusRes.exitCode).toBe(0)
    expect(JSON.parse(statusRes.stdout).pools[0].strategy).toBe("round_robin")
    expect(resetRes.exitCode).toBe(0)
    expect(resetRes.stdout).toContain("Reset pool health")

    const remMock = await cli(["integration", "remove", "openai", "Work-Alpha", "--server", url])
    expect(remMock.exitCode).toBe(0)
    expect(remMock.stdout).toContain("Removed account from OpenAI")
  })

  test("runs end-to-end live server multi-account pool workflow without exposing secrets", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sanscode-pool-e2e-"))
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const password = "e2e-test-password"
    const env = isolatedEnv(root, {
      SANSCODE_PASSWORD: password,
      SANSCODE_CONFIG_DIR: path.join(root, "config"),
      SANSCODE_DB: path.join(root, "sanscode.db"),
      SANSCODE_DISABLE_FILEWATCHER: "true",
      SANSCODE_DISABLE_MODELS_FETCH: "true",
      SANSCODE_TEST_HOME: root,
      SANSCODE_CLI_CONFIG_CONTENT: undefined,
      SANSCODE_CONFIG_CONTENT: "{}",
    })
    const server = Bun.spawn([process.execPath, "run", "src/index.ts", "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: path.join(import.meta.dir, ".."),
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const secret1 = "sk-sanscode-e2e-secret-one-111111"
    const secret2 = "sk-sanscode-e2e-secret-two-222222"

    try {
      const deadline = Date.now() + 22_000
      let ready = false
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${url}/api/info`, {
            headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
          })
          if (res.ok) {
            ready = true
            break
          }
        } catch {}
        await Bun.sleep(100)
      }
      expect(ready).toBe(true)

      const cliDir = path.join(import.meta.dir, "..")
      const locQuery = `location[directory]=${encodeURIComponent(cliDir)}`

      const c1 = await cli(
        ["integration", "connect", "openai", "--api-key", secret1, "--label", "E2E-One", "--server", url],
        env,
      )
      expect(c1.exitCode).toBe(0)
      expect(c1.stdout + c1.stderr).not.toContain(secret1)

      const c2Res = await fetch(`${url}/api/integration/openai/connect/key?${locQuery}`, {
        method: "POST",
        headers: {
          authorization: `Basic ${btoa(`opencode:${password}`)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ key: secret2, label: "E2E-Two" }),
      })
      expect(c2Res.status).toBe(204)

      const poolOut = await cli(["integration", "pool", "openai", "--json", "--server", url], env)
      expect(poolOut.exitCode).toBe(0)
      expect(poolOut.stdout).not.toContain(secret1)
      expect(poolOut.stdout).not.toContain(secret2)
      const summary = JSON.parse(poolOut.stdout) as {
        totalAccounts: number
        accounts: Array<{ accountKey: string; credentialID: string | null; label: string }>
      }
      expect(summary.totalAccounts).toBe(2)

      const acctOne = summary.accounts.find((a) => a.label === "E2E-One")
      const acctTwo = summary.accounts.find((a) => a.label === "E2E-Two")
      expect(acctOne).toBeDefined()
      expect(acctTwo?.credentialID).toBeTruthy()

      const disableRes = await fetch(`${url}/api/pool/openai/account?${locQuery}`, {
        method: "PATCH",
        headers: {
          authorization: `Basic ${btoa(`opencode:${password}`)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ accountKey: acctOne!.accountKey, enabled: false }),
      })
      expect(disableRes.status).toBe(200)

      const stratRes = await fetch(`${url}/api/pool/strategy?${locQuery}`, {
        method: "POST",
        headers: {
          authorization: `Basic ${btoa(`opencode:${password}`)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ strategy: "round_robin" }),
      })
      expect(stratRes.status).toBe(204)

      const remRes = await fetch(`${url}/api/credential/${encodeURIComponent(acctTwo!.credentialID!)}`, {
        method: "DELETE",
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
      })
      expect(remRes.status).toBe(204)

      const afterRes = await fetch(`${url}/api/pool/openai?${locQuery}`, {
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
      })
      expect(afterRes.status).toBe(200)
      const afterBody = (await afterRes.json()) as {
        data: { totalAccounts: number; availableAccounts: number; strategy: string }
      }
      expect(afterBody.data.totalAccounts).toBe(1)
      expect(afterBody.data.availableAccounts).toBe(0)
      expect(afterBody.data.strategy).toBe("round_robin")
    } finally {
      server.kill("SIGKILL")
      await server.exited
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => undefined)
    }
  })
})
