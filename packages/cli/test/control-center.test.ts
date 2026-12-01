import { describe, expect, test } from "bun:test"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { mkdtemp, rm } from "node:fs/promises"
// @ts-expect-error @types/ws is not linked into @opencode/cli; runtime ws client matches test helper.
import WebSocket from "ws"
import {
  DashboardSecurityGuard,
  isAllowedHostHeader,
  isAllowedOrigin,
  isLoopbackRemoteAddress,
  maskAccountIdentifier,
  redactSensitiveText,
} from "../src/control-center/security"
import { startControlCenterServer } from "../src/control-center/server"
import { isolatedEnv } from "./fixture/environment"

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function runCli(args: string[], env: Record<string, string | undefined>) {
  const proc = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe("SansCode Local Control Center", () => {
  test("enforces localhost-only host, origin, CSRF, and secret redaction security guards", () => {
    expect(isLoopbackRemoteAddress("127.0.0.1")).toBe(true)
    expect(isLoopbackRemoteAddress("::1")).toBe(true)
    expect(isLoopbackRemoteAddress("::ffff:127.0.0.1")).toBe(true)
    expect(isLoopbackRemoteAddress("192.168.1.25")).toBe(false)

    expect(isAllowedHostHeader("127.0.0.1:9999", 9999)).toBe(true)
    expect(isAllowedHostHeader("localhost:9999", 9999)).toBe(true)
    expect(isAllowedHostHeader("evil.attacker:9999", 9999)).toBe(false)
    expect(isAllowedHostHeader("127.0.0.1:8888", 9999)).toBe(false)

    expect(isAllowedOrigin("http://127.0.0.1:9999", "same-origin", 9999)).toBe(true)
    expect(isAllowedOrigin("https://evil.example", "cross-site", 9999)).toBe(false)
    expect(isAllowedOrigin("http://127.0.0.1:9999", "cross-site", 9999)).toBe(false)

    expect(maskAccountIdentifier("credential:cred_22d918e70001sjknaribbOkkQy")).toBe("credential:cred_22d...kkQy")
    const leaked = "Bearer eyJhbGciOi.payloadSig.sig and AIzaSecretKeyValue1234567890 and api_key=sk-1234567890abcdef"
    const clean = redactSensitiveText(leaked)
    expect(clean).not.toContain("eyJhbGciOi")
    expect(clean).not.toContain("AIzaSecretKeyValue")
    expect(clean).not.toContain("sk-1234567890abcdef")

    const guard = new DashboardSecurityGuard(9999)
    expect(guard).toBeDefined()
  })

  test("fails explicitly on port conflict (EADDRINUSE) instead of silently picking another port", async () => {
    const busyPort = await freePort()
    const blocker = net.createServer()
    await new Promise<void>((resolve) => blocker.listen(busyPort, "127.0.0.1", () => resolve()))
    try {
      let caught: Error | undefined
      try {
        await startControlCenterServer({
          endpoint: { url: "http://127.0.0.1:1" },
          port: busyPort,
        })
      } catch (err) {
        caught = err as Error
      }
      expect(caught).toBeDefined()
      expect(caught!.message).toContain(String(busyPort))
      expect(caught!.message.toLowerCase()).toContain("already in use")
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  test("synchronizes live CLI and dashboard account actions, pool state, logs, security, and graceful shutdown", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sanscode-cc-e2e-"))
    const backendPort = await freePort()
    const ccPort = await freePort()
    const backendUrl = `http://127.0.0.1:${backendPort}`
    const backendPassword = "cc-backend-secret-password"
    const env = isolatedEnv(root, {
      SANSCODE_PASSWORD: backendPassword,
      SANSCODE_DISABLE_BROWSER_OPEN: "true",
      SANSCODE_CONFIG_DIR: path.join(root, "config"),
      SANSCODE_DB: path.join(root, "sanscode.db"),
      SANSCODE_DISABLE_FILEWATCHER: "true",
      SANSCODE_DISABLE_MODELS_FETCH: "true",
      SANSCODE_TEST_HOME: root,
      SANSCODE_CLI_CONFIG_CONTENT: undefined,
      SANSCODE_CONFIG_CONTENT: "{}",
    })

    const serverProc = Bun.spawn(
      [process.execPath, "run", "src/index.ts", "serve", "--hostname", "127.0.0.1", "--port", String(backendPort)],
      {
        cwd: path.join(import.meta.dir, ".."),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    )

    let controlCenter: Awaited<ReturnType<typeof startControlCenterServer>> | undefined
    let ws: InstanceType<typeof WebSocket> | undefined

    const secretCliA = "AIzaCliGoogleAccountOne_1234567890"
    const secretCliB = "AIzaCliGoogleAccountTwo_0987654321"
    const secretDash = "sk-DashboardCreatedOpenAI_9988776655"

    try {
      // Wait for real SansCode backend server
      const deadline = Date.now() + 45_000
      let ready = false
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${backendUrl}/api/info`, {
            headers: { authorization: `Basic ${btoa(`opencode:${backendPassword}`)}` },
          })
          if (r.ok) {
            ready = true
            break
          }
        } catch {}
        await Bun.sleep(100)
      }
      expect(ready).toBe(true)

      controlCenter = await startControlCenterServer({
        endpoint: {
          url: backendUrl,
          auth: { type: "basic", username: "opencode", password: backendPassword },
        },
        port: ccPort,
        directory: path.join(import.meta.dir, ".."),
        version: "test-cc",
        paths: { data: root, log: path.join(root, "logs") },
      })

      expect(controlCenter.host).toBe("127.0.0.1")
      expect(controlCenter.port).toBe(ccPort)
      expect(controlCenter.url).toBe(`http://127.0.0.1:${ccPort}`)

      // 1) Serve dashboard HTML & handshake cookie + CSRF token
      const pageRes = await fetch(`${controlCenter.url}/`)
      expect(pageRes.status).toBe(200)
      expect(pageRes.headers.get("x-frame-options")).toBe("DENY")
      expect(pageRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")

      const handshakeRes = await fetch(`${controlCenter.url}/api/dashboard/handshake`)
      expect(handshakeRes.status).toBe(200)
      const setCookie = handshakeRes.headers.get("set-cookie") ?? ""
      expect(setCookie).toContain("sanscode_cc_sid=")
      expect(setCookie).toContain("HttpOnly")
      expect(setCookie).toContain("SameSite=Strict")
      const cookiePair = setCookie.split(";")[0]!
      const handshake = (await handshakeRes.json()) as { csrfToken: string; publicMode: boolean }
      expect(handshake.csrfToken.length).toBeGreaterThan(16)
      expect(handshake.publicMode).toBe(false)

      // 2) Security checks: unauthenticated mutating request / missing CSRF / wrong Host / cross-origin must fail
      const unauthMut = await fetch(`${controlCenter.url}/api/dashboard/pool/strategy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ strategy: "round_robin" }),
      })
      expect(unauthMut.status).toBe(401)

      const missingCsrf = await fetch(`${controlCenter.url}/api/dashboard/pool/strategy`, {
        method: "POST",
        headers: { cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({ strategy: "round_robin" }),
      })
      expect(missingCsrf.status).toBe(403)

      const crossSiteRes = await fetch(`${controlCenter.url}/api/dashboard/pool/strategy`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": handshake.csrfToken,
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ strategy: "round_robin" }),
      })
      expect(crossSiteRes.status).toBe(403)

      // 3) Connect authenticated WebSocket and reject invalid-origin WebSocket upgrades
      const badWs = new WebSocket(`ws://127.0.0.1:${ccPort}/ws`, {
        headers: { cookie: cookiePair, origin: "https://evil.example" },
      })
      const badWsRejected = await new Promise<boolean>((resolve) => {
        badWs.once("error", () => resolve(true))
        badWs.once("unexpected-response", () => resolve(true))
        badWs.once("open", () => resolve(false))
      })
      expect(badWsRejected).toBe(true)

      const receivedWsMessages: Array<{ type: string; data?: { accounts?: Array<{ label: string }> } }> = []
      ws = new WebSocket(`ws://127.0.0.1:${ccPort}/ws`, {
        headers: { cookie: cookiePair, origin: controlCenter.url },
      })
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve())
        ws!.once("error", reject)
      })
      ws.on("message", (raw: unknown) => {
        try {
          receivedWsMessages.push(JSON.parse(String(raw)))
        } catch {}
      })

      // 4) Connect 2 Google accounts through CLI and confirm real-time sync into Dashboard state & WS
      const c1 = await runCli(
        ["integration", "connect", "google", "--api-key", secretCliA, "--label", "CLI Google 1", "--server", backendUrl],
        env,
      )
      expect(c1.exitCode).toBe(0)
      const c2 = await runCli(
        ["integration", "connect", "google", "--api-key", secretCliB, "--label", "CLI Google 2", "--server", backendUrl],
        env,
      )
      expect(c2.exitCode).toBe(0)

      // Wait for Bus -> EventFeed -> ControlCenterBridge -> WebSocket push (without relying only on manual fetch)
      const syncDeadline = Date.now() + 8_000
      let wsSynced = false
      while (Date.now() < syncDeadline) {
        if (receivedWsMessages.some((m) => m.type === "snapshot" && (m.data?.accounts?.length ?? 0) === 2)) {
          wsSynced = true
          break
        }
        await Bun.sleep(50)
      }
      expect(wsSynced).toBe(true)

      const stateRes = await fetch(`${controlCenter.url}/api/dashboard/state`, { headers: { cookie: cookiePair } })
      const stateAfterCli = (await stateRes.json()) as {
        overview: { totalAccounts: number }
        accounts: Array<{ label: string; maskedAccountID: string; integrationID: string }>
      }
      expect(stateAfterCli.overview.totalAccounts).toBe(2)
      expect(stateAfterCli.accounts.map((a) => a.label).sort()).toEqual(["CLI Google 1", "CLI Google 2"])

      // 5) Connect an account through Dashboard API (CSRF protected) and verify CLI sees it immediately
      const dashAdd = await fetch(`${controlCenter.url}/api/dashboard/accounts/connect/key`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": handshake.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ integrationID: "openai", key: secretDash, label: "Dashboard OpenAI" }),
      })
      expect(dashAdd.status).toBe(200)

      const cliPool = await runCli(["integration", "pool", "--json", "--server", backendUrl], env)
      expect(cliPool.exitCode).toBe(0)
      expect(cliPool.stdout).toContain("Dashboard OpenAI")

      // 6) Verify logs, strategy update, and account removal from Dashboard syncs back to CLI, with ZERO secret leakage
      const stratRes = await fetch(`${controlCenter.url}/api/dashboard/pool/strategy`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": handshake.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ strategy: "round_robin" }),
      })
      expect(stratRes.status).toBe(200)

      const fullStateRes = await fetch(`${controlCenter.url}/api/dashboard/state`, { headers: { cookie: cookiePair } })
      const fullStateText = await fullStateRes.text()
      expect(fullStateText).not.toContain(secretCliA)
      expect(fullStateText).not.toContain(secretCliB)
      expect(fullStateText).not.toContain(secretDash)
      expect(fullStateText).not.toContain(backendPassword)

      const fullState = JSON.parse(fullStateText) as {
        accounts: Array<{ integrationID: string; credentialID: string | null; label: string }>
        models: {
          defaultModel: string | null
          counts: { total: number; ready: number; active: number; disconnected: number }
          models: Array<{
            providerID: string
            id: string
            status: string
            isDefault: boolean
            enabled: boolean
            readyAccounts: number
          }>
        }
        settings: { controlCenterHost: string; defaultStrategy: string }
      }
      expect(fullState.settings.controlCenterHost).toBe("127.0.0.1")
      expect(fullState.settings.defaultStrategy).toBe("round_robin")

      // 6b) Verify live Model Availability detection & bidirectional default-model sync between Dashboard and CLI
      const googleModels = fullState.models.models.filter((m) => m.providerID === "google")
      expect(googleModels.length).toBeGreaterThan(1)
      expect(googleModels.some((m) => m.readyAccounts === 2 && m.status === "ready")).toBe(true)

      const unauthProbe = await fetch(`${controlCenter.url}/api/dashboard/models/probe`, {
        method: "POST",
        headers: { cookie: cookiePair, "content-type": "application/json" },
        body: JSON.stringify({ providerID: "google" }),
      })
      expect(unauthProbe.status).toBe(403)

      const targetModelA =
        googleModels.find((m) => m.id === "gemini-3.5-flash-lite") ?? googleModels[0]!
      const targetModelB =
        googleModels.find((m) => m.id !== targetModelA.id && m.enabled !== false) ?? googleModels[1]!

      const setDashDef = await fetch(`${controlCenter.url}/api/dashboard/models/default`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": handshake.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ providerID: targetModelA.providerID, modelID: targetModelA.id }),
      })
      expect(setDashDef.status).toBe(200)
      const dashDefBody = (await setDashDef.json()) as { ok: boolean; data: { defaultModel: string | null } }
      expect(dashDefBody.data.defaultModel).toBe(`${targetModelA.providerID}/${targetModelA.id}`)

      const cliModelsStatus = await runCli(["models", "--status", "--json", "--server", backendUrl], env)
      expect(cliModelsStatus.exitCode).toBe(0)
      const parsedCliModels = JSON.parse(cliModelsStatus.stdout) as {
        defaultModel: string | null
        models: Array<{ providerID: string; id: string; isDefault: boolean; status: string }>
      }
      expect(parsedCliModels.defaultModel).toBe(`${targetModelA.providerID}/${targetModelA.id}`)
      expect(
        parsedCliModels.models.find((m) => m.providerID === targetModelA.providerID && m.id === targetModelA.id)
          ?.isDefault,
      ).toBe(true)

      const cliSwitchDef = await runCli(
        ["models", "--set-default", `${targetModelB.providerID}/${targetModelB.id}`, "--server", backendUrl],
        env,
      )
      expect(cliSwitchDef.exitCode).toBe(0)

      const stateAfterCliDefault = await fetch(`${controlCenter.url}/api/dashboard/models`, {
        headers: { cookie: cookiePair },
      })
      const dashModelsAfterCli = (await stateAfterCliDefault.json()) as {
        data: { defaultModel: string | null }
      }
      expect(dashModelsAfterCli.data.defaultModel).toBe(`${targetModelB.providerID}/${targetModelB.id}`)

      const openaiAcct = fullState.accounts.find((a) => a.label === "Dashboard OpenAI")
      expect(openaiAcct?.credentialID).toBeTruthy()

      const delRes = await fetch(`${controlCenter.url}/api/dashboard/accounts/openai`, {
        method: "DELETE",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": handshake.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ credentialID: openaiAcct!.credentialID }),
      })
      expect(delRes.status).toBe(200)

      const cliPoolAfterDel = await runCli(["integration", "pool", "--json", "--server", backendUrl], env)
      expect(cliPoolAfterDel.exitCode).toBe(0)
      expect(cliPoolAfterDel.stdout).not.toContain("Dashboard OpenAI")

      // 7) Graceful shutdown stops listener & rejects subsequent fetches
      await controlCenter.stop()
      let unreachable = false
      try {
        await fetch(`${controlCenter.url}/api/dashboard/state`)
      } catch {
        unreachable = true
      }
      expect(unreachable).toBe(true)
      controlCenter = undefined
    } finally {
      ws?.terminate()
      await controlCenter?.stop().catch(() => undefined)
      serverProc.kill("SIGKILL")
      await serverProc.exited
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => undefined)
    }
  }, 120_000)

  test("executes OpenCode OAuth flow, cold plugin activation, multi-account sync, error reporting, and open-url security", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sanscode-cc-oauth-e2e-"))
    const backendPort = await freePort()
    const ccPort = await freePort()
    const backendUrl = `http://127.0.0.1:${backendPort}`
    const backendPassword = "cc-oauth-secret-password"
    const env = isolatedEnv(root, {
      SANSCODE_PASSWORD: backendPassword,
      SANSCODE_DISABLE_BROWSER_OPEN: "true",
      SANSCODE_CONFIG_DIR: path.join(root, "config"),
      SANSCODE_DB: path.join(root, "sanscode.db"),
      SANSCODE_DISABLE_FILEWATCHER: "true",
      SANSCODE_DISABLE_MODELS_FETCH: "true",
      SANSCODE_TEST_HOME: root,
      SANSCODE_CLI_CONFIG_CONTENT: undefined,
      SANSCODE_CONFIG_CONTENT: "{}",
    })

    let issueIndex = 0
    const tokenPollCounts = new Map<string, number>()
    let failNextCodeRequest = false

    const mockConsole = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const url = new URL(request.url)
        if (url.pathname === "/auth/device/code") {
          if (failNextCodeRequest) {
            failNextCodeRequest = false
            return Response.json({ error: "rate_limited", message: "Upstream rejected device request" }, { status: 429 })
          }
          issueIndex += 1
          const idx = issueIndex
          const deviceCode = `dev_code_${idx}`
          tokenPollCounts.set(deviceCode, 0)
          return Response.json({
            device_code: deviceCode,
            user_code: `OPCD-${idx}00${idx}`,
            verification_uri: "/console/device",
            verification_uri_complete: `/console/device?user_code=OPCD-${idx}00${idx}&client_id=opencode-cli`,
            expires_in: 600,
            interval: 0,
          })
        }
        if (url.pathname === "/auth/device/token") {
          const payload = (await request.json().catch(() => ({}))) as { device_code?: string }
          const dev = payload.device_code ?? "dev_code_1"
          const count = (tokenPollCounts.get(dev) ?? 0) + 1
          tokenPollCounts.set(dev, count)
          if (count < 2) {
            return Response.json({ error: "authorization_pending" }, { status: 400 })
          }
          const idx = dev.endsWith("_2") ? 2 : 1
          return Response.json({
            access_token: `mock_opencode_access_secret_${idx}`,
            refresh_token: `mock_opencode_refresh_secret_${idx}`,
            expires_in: 3600,
            org_id: `org_${idx}`,
          })
        }
        if (url.pathname === "/api/user") {
          const auth = request.headers.get("authorization") ?? ""
          const idx = auth.includes("_2") ? 2 : 1
          return Response.json({ id: `user_${idx}`, email: `dev${idx}@sanscode.test` })
        }
        if (url.pathname === "/api/orgs") {
          const auth = request.headers.get("authorization") ?? ""
          const idx = auth.includes("_2") ? 2 : 1
          return Response.json([{ id: `org_${idx}`, name: `Workspace ${idx}` }])
        }
        if (url.pathname === "/api/v2/config") {
          return Response.json({ providers: {} })
        }
        return new Response("Not found", { status: 404 })
      },
    })

    const mockConsoleUrl = `http://127.0.0.1:${mockConsole.port}`

    const serverProc = Bun.spawn(
      [process.execPath, "run", "src/index.ts", "serve", "--hostname", "127.0.0.1", "--port", String(backendPort)],
      {
        cwd: path.join(import.meta.dir, ".."),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    )

    let controlCenter: Awaited<ReturnType<typeof startControlCenterServer>> | undefined

    try {
      const deadline = Date.now() + 45_000
      let ready = false
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${backendUrl}/api/info`, {
            headers: { authorization: `Basic ${btoa(`opencode:${backendPassword}`)}` },
          })
          if (r.ok) {
            ready = true
            break
          }
        } catch {}
        await Bun.sleep(100)
      }
      expect(ready).toBe(true)

      controlCenter = await startControlCenterServer({
        endpoint: {
          url: backendUrl,
          auth: { type: "basic", username: "opencode", password: backendPassword },
        },
        port: ccPort,
        directory: path.join(import.meta.dir, ".."),
        version: "test-oauth",
        paths: { data: root, log: path.join(root, "logs") },
      })

      const hsRes = await fetch(`${controlCenter.url}/api/dashboard/handshake`)
      expect(hsRes.status).toBe(200)
      const cookiePair = (hsRes.headers.get("set-cookie") ?? "").split(";")[0]!
      const hs = (await hsRes.json()) as { csrfToken: string }

      // 1) Wait up to 5s for builtin plugins (OpencodePlugin) to publish OAuth methods via event sync into Dashboard state
      let oauthMethod:
        | {
            type: string
            id?: string
            label?: string
            form?: Array<{ id: string; hidden?: boolean; default?: unknown; format?: string }>
          }
        | undefined
      const pluginDeadline = Date.now() + 8_000
      while (Date.now() < pluginDeadline) {
        const initialStateRes = await fetch(`${controlCenter.url}/api/dashboard/state`, {
          headers: { cookie: cookiePair },
        })
        expect(initialStateRes.status).toBe(200)
        const initialState = (await initialStateRes.json()) as {
          integrations: Array<{
            id: string
            methods: Array<{
              type: string
              id?: string
              label?: string
              form?: Array<{ id: string; hidden?: boolean; default?: unknown; format?: string }>
            }>
          }>
        }
        const opencodeInt = initialState.integrations.find((i) => i.id === "opencode")
        oauthMethod = opencodeInt?.methods.find((m) => m.type === "oauth" && m.id === "device")
        if (oauthMethod) break
        await Bun.sleep(100)
      }
      expect(oauthMethod).toBeDefined()
      expect(oauthMethod!.form?.[0]).toMatchObject({
        id: "server",
        hidden: true,
        default: "https://opencode.ai/console",
        format: "uri",
      })

      // 2) Connect 1st OpenCode OAuth account via Control Center and confirm single-wrapped payload + polling completion
      const startRes1 = await fetch(`${controlCenter.url}/api/dashboard/accounts/connect/oauth`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": hs.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          integrationID: "opencode",
          methodID: "device",
          label: "OpenCode Personal",
          answer: { server: mockConsoleUrl },
          openBrowser: true,
        }),
      })
      expect(startRes1.status).toBe(200)
      const startBody1 = (await startRes1.json()) as {
        data: { attemptID: string; url: string; instructions?: string; mode: string }
        browserOpened?: boolean
      }
      expect(startBody1.browserOpened).toBe(false)
      expect(startBody1.data.attemptID).toBeTruthy()
      expect(startBody1.data.mode).toBe("auto")
      expect(startBody1.data.url).toContain("user_code=OPCD-1001")
      expect(startBody1.data.instructions).toContain("OPCD-1001")

      const ccUrl = controlCenter.url
      const waitOAuthComplete = async (attemptID: string) => {
        const pollUntil = Date.now() + 10_000
        let lastStatus = "pending"
        while (Date.now() < pollUntil) {
          const stRes = await fetch(
            `${ccUrl}/api/dashboard/accounts/connect/oauth/opencode/${encodeURIComponent(attemptID)}`,
            { headers: { cookie: cookiePair } },
          )
          expect(stRes.status).toBe(200)
          const stJson = (await stRes.json()) as { data: { status: string; message?: string } }
          lastStatus = stJson.data.status
          if (lastStatus !== "pending") return stJson.data
          await Bun.sleep(100)
        }
        throw new Error(`Timed out waiting for OAuth completion (last=${lastStatus})`)
      }

      const st1 = await waitOAuthComplete(startBody1.data.attemptID)
      expect(st1.status).toBe("complete")

      // 3) Connect 2nd OpenCode OAuth account and ensure multi-account sync + zero token leakage
      const startRes2 = await fetch(`${controlCenter.url}/api/dashboard/accounts/connect/oauth`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": hs.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          integrationID: "opencode",
          methodID: "device",
          label: "OpenCode Team",
          answer: { server: mockConsoleUrl },
          openBrowser: false,
        }),
      })
      expect(startRes2.status).toBe(200)
      const startBody2 = (await startRes2.json()) as { data: { attemptID: string } }
      const st2 = await waitOAuthComplete(startBody2.data.attemptID)
      expect(st2.status).toBe("complete")

      const stateAfterOAuthText = await (
        await fetch(`${controlCenter.url}/api/dashboard/state`, { headers: { cookie: cookiePair } })
      ).text()
      expect(stateAfterOAuthText).not.toContain("mock_opencode_access_secret_1")
      expect(stateAfterOAuthText).not.toContain("mock_opencode_refresh_secret_1")
      expect(stateAfterOAuthText).not.toContain("mock_opencode_access_secret_2")

      const stateAfterOAuth = JSON.parse(stateAfterOAuthText) as {
        accounts: Array<{
          integrationID: string
          label: string
          authType: string | null
          authStatus: string
          credentialID: string | null
          email?: string
        }>
      }
      const ocAccounts = stateAfterOAuth.accounts.filter((a) => a.integrationID === "opencode")
      expect(ocAccounts.length).toBe(2)
      expect(ocAccounts.every((a) => a.authType === "oauth" && a.authStatus === "connected")).toBe(true)
      expect(ocAccounts.map((a) => a.label).sort()).toEqual(["OpenCode Personal", "OpenCode Team"])

      const cliPoolOAuth = await runCli(["integration", "pool", "--json", "--server", backendUrl], env)
      expect(cliPoolOAuth.exitCode).toBe(0)
      expect(cliPoolOAuth.stdout).toContain("OpenCode Personal")
      expect(cliPoolOAuth.stdout).toContain("OpenCode Team")

      // 4) Error reporting & validation checks (never simulate success, return clear errors)
      failNextCodeRequest = true
      const failedStart = await fetch(`${controlCenter.url}/api/dashboard/accounts/connect/oauth`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": hs.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          integrationID: "opencode",
          methodID: "device",
          answer: { server: mockConsoleUrl },
          openBrowser: false,
        }),
      })
      expect(failedStart.status).toBeGreaterThanOrEqual(400)
      const failedBody = (await failedStart.json()) as { error?: string }
      expect(failedBody.error).toBeTruthy()

      const badMethodRes = await fetch(`${controlCenter.url}/api/dashboard/accounts/connect/oauth`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": hs.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ integrationID: "opencode", methodID: "nonexistent", openBrowser: false }),
      })
      expect(badMethodRes.status).toBe(400)

      const unsafeOpenRes = await fetch(`${controlCenter.url}/api/dashboard/open-url`, {
        method: "POST",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": hs.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ url: "javascript:alert(1)" }),
      })
      expect(unsafeOpenRes.status).toBe(200)
      const unsafeOpenBody = (await unsafeOpenRes.json()) as { opened: boolean; error?: string }
      expect(unsafeOpenBody.opened).toBe(false)
      expect(unsafeOpenBody.error).toContain("http or https")

      // 5) Disconnect/remove one OpenCode OAuth account via Dashboard and confirm CLI sync
      const toRemove = ocAccounts.find((a) => a.label === "OpenCode Team")!
      const delRes = await fetch(`${controlCenter.url}/api/dashboard/accounts/opencode`, {
        method: "DELETE",
        headers: {
          cookie: cookiePair,
          "x-sanscode-csrf": hs.csrfToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ credentialID: toRemove.credentialID }),
      })
      expect(delRes.status).toBe(200)

      const cliPoolAfterLogout = await runCli(["integration", "pool", "--json", "--server", backendUrl], env)
      expect(cliPoolAfterLogout.exitCode).toBe(0)
      expect(cliPoolAfterLogout.stdout).toContain("OpenCode Personal")
      expect(cliPoolAfterLogout.stdout).not.toContain("OpenCode Team")
    } finally {
      mockConsole.stop(true)
      await controlCenter?.stop().catch(() => undefined)
      serverProc.kill("SIGKILL")
      await serverProc.exited
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => undefined)
    }
  }, 120_000)
})
