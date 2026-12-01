import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv, transpilerCache } from "./fixture/environment"

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => {
        if (!address || typeof address === "string") return reject(new Error("Failed to resolve free port"))
        resolve(address.port)
      })
    })
  })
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

function testEnv(root: string, overrides: Record<string, string | undefined> = {}) {
  return isolatedEnv(root, {
    SANSCODE_CONFIG_DIR: path.join(root, "config"),
    SANSCODE_DB: path.join(root, "sanscode.db"),
    SANSCODE_DISABLE_FILEWATCHER: "true",
    SANSCODE_DISABLE_MODELS_FETCH: "true",
    SANSCODE_TEST_HOME: root,
    SANSCODE_CLI_CONFIG_CONTENT: undefined,
    SANSCODE_CONFIG_CONTENT: "{}",
    SANSCODE_PUBLIC: undefined,
    SANSCODE_ANONYMOUS: undefined,
    OPENCODE_PUBLIC: undefined,
    ...overrides,
  })
}

async function waitForServerPlugins(url: string, password: string, dir: string) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    try {
      const info = await fetch(`${url}/api/info`, {
        headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
      })
      if (info.ok) {
        const plugins = await fetch(`${url}/api/plugin?location[directory]=${encodeURIComponent(dir)}`, {
          headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
        })
        if (plugins.ok) {
          const body = (await plugins.json()) as { data?: unknown[] }
          if (Array.isArray(body.data) && body.data.length > 0) return true
        }
      }
    } catch {}
    await Bun.sleep(100)
  }
  return false
}

describe("SansCode PUBLIC / ANONYMOUS CLI", () => {
  test(
    "configures independent public provider and local keys without exposing secrets",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "sanscode-cli-cfg-"))
      const env = testEnv(root)
      const localSecret = "sk-local-public-secret-778899"

      try {
        const pathRes = await cli(["config", "path"], env)
        expect(pathRes.exitCode).toBe(0)
        expect(pathRes.stdout).toContain("public.json")
        expect(pathRes.stdout).toContain("public-keys.json")

        const setRes = await cli(
          [
            "config",
            "provider",
            "set",
            "anon-mock",
            "--url",
            "http://127.0.0.1:49999/v1",
            "--model",
            "anon-model",
            "--header",
            "X-Public-Client: sanscode-test",
            "--default",
            "--json",
          ],
          env,
        )
        expect(setRes.exitCode).toBe(0)
        const setPayload = JSON.parse(setRes.stdout)
        expect(setPayload.config.defaultModel).toBe("anon-mock/anon-model")
        expect(setPayload.config.providers["anon-mock"].baseURL).toBe("http://127.0.0.1:49999/v1")

        const keyRes = await cli(["config", "provider", "key", "anon-mock", localSecret, "--json"], env)
        expect(keyRes.exitCode).toBe(0)
        expect(keyRes.stdout).not.toContain(localSecret)
        expect(JSON.parse(keyRes.stdout).keyConfigured["anon-mock"]).toBe(true)

        const listRes = await cli(["config", "provider", "list", "--json"], env)
        expect(listRes.exitCode).toBe(0)
        expect(listRes.stdout).not.toContain(localSecret)

        const privacyRes = await cli(
          ["config", "privacy", "--strip-metadata", "true", "--strip-attribution", "true", "--json"],
          env,
        )
        expect(privacyRes.exitCode).toBe(0)
        expect(JSON.parse(privacyRes.stdout).config.stripMetadata).toBe(true)

        const unkeyRes = await cli(["config", "provider", "key", "anon-mock", "--remove", "--json"], env)
        expect(unkeyRes.exitCode).toBe(0)
        const unkeyPayload = JSON.parse(unkeyRes.stdout) as {
          removed: boolean
          snapshot: { keyConfigured: Record<string, boolean> }
        }
        expect(unkeyPayload.removed).toBe(true)
        expect(unkeyPayload.snapshot.keyConfigured["anon-mock"]).toBe(false)
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => undefined)
      }
    },
    { timeout: 60_000 },
  )

  test(
    "isolates --public and --anonymous auth status and provider list from saved accounts and enforces --server guard",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "sanscode-cli-auth-"))
      const cfgDir = path.join(root, "config")
      const env = testEnv(root, {
        OPENAI_API_KEY: "sk-ambient-openai-should-ignore",
        OPENCODE_API_KEY: "sk-ambient-opencode-should-ignore",
      })
      const savedAccountSecret = "sk-saved-db-account-999111"

      const serverPort = await freePort()
      const serverUrl = `http://127.0.0.1:${serverPort}`
      const serverPassword = "cli-public-auth-password"
      const cliDir = path.join(import.meta.dir, "..")
      const serverProc = Bun.spawn(
        [process.execPath, "run", "src/index.ts", "serve", "--hostname", "127.0.0.1", "--port", String(serverPort)],
        {
          cwd: cliDir,
          env: { ...env, SANSCODE_PASSWORD: serverPassword },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      )

      try {
        expect(await waitForServerPlugins(serverUrl, serverPassword, cliDir)).toBe(true)

        const connectRes = await fetch(
          `${serverUrl}/api/integration/openai/connect/key?location[directory]=${encodeURIComponent(cliDir)}`,
          {
            method: "POST",
            headers: {
              authorization: `Basic ${btoa(`opencode:${serverPassword}`)}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ key: savedAccountSecret, label: "Saved-Account" }),
          },
        )
        expect(connectRes.status).toBe(204)

        await mkdir(cfgDir, { recursive: true })
        await writeFile(
          path.join(cfgDir, "public.json"),
          JSON.stringify({
            defaultModel: "anon-mock/anon-chat",
            stripMetadata: true,
            stripAttribution: true,
            providers: {
              "anon-mock": {
                name: "Anon Mock",
                package: "@opencode/ai/providers/openai-compatible",
                baseURL: "http://127.0.0.1:49999/v1",
                enabled: true,
                models: { "anon-chat": { name: "Anon Chat" } },
              },
            },
          }),
        )

        const [rejectAuthServer, authPub, authAnon, provPub] = await Promise.all([
          cli(["auth", "status", "--public", "--server", serverUrl], { ...env, SANSCODE_PASSWORD: serverPassword }),
          cli(["auth", "status", "--public", "--json"], env),
          cli(["auth", "status", "--anonymous", "--json"], env),
          cli(["provider", "list", "--public", "--json"], env),
        ])

        expect(rejectAuthServer.exitCode).not.toBe(0)
        expect(rejectAuthServer.stdout + rejectAuthServer.stderr).toContain("not running in PUBLIC/ANONYMOUS mode")

        expect(authPub.exitCode).toBe(0)
        const authPubData = JSON.parse(authPub.stdout)
        expect(authPubData.publicMode).toBe(true)
        expect(authPubData.standalone).toBe(true)
        expect(authPubData.accounts).toEqual([])

        expect(authAnon.exitCode).toBe(0)
        expect(JSON.parse(authAnon.stdout).publicMode).toBe(true)

        expect(provPub.exitCode).toBe(0)
        const provData = JSON.parse(provPub.stdout)
        expect(provData.mode).toBe("public")
        const mockEntry = provData.providers.find((p: { id: string }) => p.id === "anon-mock")
        expect(mockEntry).toBeDefined()
        expect(mockEntry.authMode).toBe("public-anonymous")

        // Verify saved DB account remained untouched.
        const credsAfter = await fetch(`${serverUrl}/api/credential`, {
          headers: { authorization: `Basic ${btoa(`opencode:${serverPassword}`)}` },
        })
        expect(credsAfter.status).toBe(200)
        const savedList = ((await credsAfter.json()) as { data: Array<{ label: string }> }).data
        expect(savedList.length).toBe(1)
        expect(savedList[0]?.label).toBe("Saved-Account")
      } finally {
        serverProc.kill("SIGKILL")
        await serverProc.exited
        await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => undefined)
      }
    },
    { timeout: 60_000 },
  )

  test(
    "executes --public run anonymously without tracking headers and surfaces genuine upstream errors in --anonymous run",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "sanscode-cli-run-"))
      const cfgDir = path.join(root, "config")
      const env = testEnv(root, {
        OPENAI_API_KEY: "sk-ambient-openai-should-ignore",
        OPENCODE_API_KEY: "sk-ambient-opencode-should-ignore",
      })

      const capturedHeaders: Record<string, string>[] = []
      let forceErrorStatus: number | undefined
      let forceErrorBody: unknown

      const mockLlm = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname.endsWith("/chat/completions") && req.method === "POST") {
            const headersObj: Record<string, string> = {}
            req.headers.forEach((value, key) => {
              headersObj[key.toLowerCase()] = value
            })
            capturedHeaders.push(headersObj)

            if (forceErrorStatus) {
              return Response.json(forceErrorBody, { status: forceErrorStatus })
            }

            const sse = [
              `data: ${JSON.stringify({
                id: "chatcmpl-anon-1",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: { role: "assistant", content: "ANONYMOUS_E2E_OK" }, finish_reason: null }],
              })}`,
              `data: ${JSON.stringify({
                id: "chatcmpl-anon-1",
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
              })}`,
              "data: [DONE]",
              "",
            ].join("\n\n")
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })
          }
          return new Response("Not Found", { status: 404 })
        },
      })

      try {
        await mkdir(cfgDir, { recursive: true })
        await writeFile(
          path.join(cfgDir, "public.json"),
          JSON.stringify({
            defaultModel: "anon-mock/anon-chat",
            stripMetadata: true,
            stripAttribution: true,
            providers: {
              "anon-mock": {
                name: "Anon Mock",
                package: "@opencode/ai/providers/openai-compatible",
                baseURL: `${mockLlm.url.toString().replace(/\/+$/, "")}/v1`,
                enabled: true,
                models: { "anon-chat": { name: "Anon Chat" } },
              },
            },
          }),
        )

        const runOk = await cli(["--public", "run", "--model", "anon-mock/anon-chat", "say ok"], env)
        expect(runOk.exitCode).toBe(0)
        expect(capturedHeaders.length).toBeGreaterThanOrEqual(1)
        const headers = capturedHeaders[0]!
        expect(headers["authorization"]).toBeUndefined()
        expect(headers["user-agent"]).toStartWith("sanscode/")
        expect(headers["x-opencode-client"]).toBeTruthy()
        expect(headers["x-opencode-client"]).not.toBe("opencode")
        expect(headers["x-opencode-session-id"]).toBeUndefined()
        expect(headers["x-opencode-parent-session-id"]).toBeUndefined()
        expect(headers["x-session-affinity"]).toBeUndefined()
        expect(headers["x-session-id"]).toBeUndefined()
        expect(headers["x-parent-session-id"]).toBeUndefined()
        expect(headers["x-opencode-project"]).toBeUndefined()
        expect(headers["x-opencode-session"]).toBeUndefined()
        expect(headers["x-opencode-org-id"]).toBeUndefined()
        expect(headers["http-referer"]).toBeUndefined()
        expect(headers["x-title"]).toBeUndefined()
        expect(headers["x-forwarded-for"]).toBeUndefined()
        expect(headers["x-real-ip"]).toBeUndefined()
        expect(headers["forwarded"]).toBeUndefined()

        forceErrorStatus = 403
        forceErrorBody = { error: { message: "Anonymous IP access blocked by upstream policy" } }
        const runErr = await cli(["--anonymous", "run", "--model", "anon-mock/anon-chat", "say fail"], env)
        expect(runErr.exitCode).not.toBe(0)
        expect(runErr.stdout + runErr.stderr).toContain("Anonymous IP access blocked by upstream policy")
      } finally {
        mockLlm.stop(true)
        await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => undefined)
      }
    },
    { timeout: 60_000 },
  )

  test("server version constant is defined", () => {
    expect(OPENCODE_VERSION.length).toBeGreaterThan(0)
  })
})
