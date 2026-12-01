import http, { type IncomingMessage, type ServerResponse } from "node:http"
import type { Duplex } from "node:stream"
import { ClientError } from "@opencode/client/promise"
import type { Endpoint } from "@opencode/client/effect/service"
import { openUrl } from "@opencode/util/open"
import { Schema } from "effect"
// @ts-expect-error @types/ws is not linked into @opencode/cli; local minimal interfaces below type-check usage.
import { WebSocket, WebSocketServer } from "ws"

interface ControlWsClient {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: "close" | "error", listener: () => void): void
}

interface ControlWsServer {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cb: (client: ControlWsClient) => void): void
  close(cb?: () => void): void
}

const WS_OPEN = WebSocket.OPEN as number
import { ControlCenterBridge } from "./backend-bridge"
import {
  applySecurityHeaders,
  CONTROL_CENTER_HOST,
  CONTROL_CENTER_PORT,
  DashboardSecurityGuard,
  redactSensitiveText,
} from "./security"
export { CONTROL_CENTER_HOST, CONTROL_CENTER_PORT } from "./security"
import { CONTROL_CENTER_CSS, CONTROL_CENTER_HTML, CONTROL_CENTER_JS } from "./ui/generated-assets"
import type { DashboardHandshake, DashboardWsMessage } from "./types"

const MAX_BODY_BYTES = 256 * 1024

const StrategySchema = Schema.Literals(["least_loaded", "round_robin", "priority"])

const FormAnswerValueSchema = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Array(Schema.String),
])

const ConnectKeySchema = Schema.Struct({
  integrationID: Schema.String.check(Schema.isMinLength(1)),
  key: Schema.String.check(Schema.isMinLength(1)),
  label: Schema.optional(Schema.String),
  answer: Schema.optional(Schema.Record(Schema.String, FormAnswerValueSchema)),
})

const ConnectOAuthSchema = Schema.Struct({
  integrationID: Schema.String.check(Schema.isMinLength(1)),
  methodID: Schema.String.check(Schema.isMinLength(1)),
  label: Schema.optional(Schema.String),
  answer: Schema.optional(Schema.Record(Schema.String, FormAnswerValueSchema)),
  openBrowser: Schema.optional(Schema.Boolean),
})

const OAuthCompleteSchema = Schema.Struct({
  code: Schema.String.check(Schema.isMinLength(1)),
})

const OpenUrlSchema = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1)),
})

const ConnectExternalSchema = Schema.Struct({
  integrationID: Schema.String.check(Schema.isMinLength(1)),
  methodID: Schema.String.check(Schema.isMinLength(1)),
  label: Schema.optional(Schema.String),
  answer: Schema.optional(Schema.Record(Schema.String, FormAnswerValueSchema)),
})

const ConnectCommandSchema = Schema.Struct({
  integrationID: Schema.String.check(Schema.isMinLength(1)),
  methodID: Schema.String.check(Schema.isMinLength(1)),
  label: Schema.optional(Schema.String),
})

const UpdateAccountSchema = Schema.Struct({
  accountKey: Schema.String.check(Schema.isMinLength(1)),
  credentialID: Schema.optional(Schema.NullOr(Schema.String)),
  label: Schema.optional(Schema.String),
  enabled: Schema.optional(Schema.Boolean),
  priority: Schema.optional(Schema.Int),
  weight: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  maxConcurrency: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
})

const RemoveAccountSchema = Schema.Struct({
  credentialID: Schema.String.check(Schema.isMinLength(1)),
})

const ResetCooldownSchema = Schema.Struct({
  integrationID: Schema.optional(Schema.String),
  accountKey: Schema.optional(Schema.String),
})

const SetStrategySchema = Schema.Struct({
  integrationID: Schema.optional(Schema.String),
  strategy: StrategySchema,
})

const UpdateSettingsSchema = Schema.Struct({
  defaultStrategy: Schema.optional(StrategySchema),
})

const ProbeModelsSchema = Schema.Struct({
  providerID: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  modelID: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  includeUnverifiedOnly: Schema.optional(Schema.Boolean),
})

const SelectDefaultModelSchema = Schema.Struct({
  providerID: Schema.String.check(Schema.isMinLength(1)),
  modelID: Schema.String.check(Schema.isMinLength(1)),
})

export type ControlCenterHandle = {
  readonly url: string
  readonly host: typeof CONTROL_CENTER_HOST
  readonly port: number
  readonly stop: () => Promise<void>
}

export type ControlCenterOptions = {
  readonly endpoint: Endpoint
  readonly port?: number
  readonly directory?: string
  readonly version?: string
  readonly paths?: { readonly data?: string; readonly log?: string }
  readonly assets?: {
    readonly html: string
    readonly css: string
    readonly js: string
  }
}

class PayloadError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

async function readJsonBody<A>(req: IncomingMessage, schema: Schema.Decoder<A>): Promise<A> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) {
      throw new PayloadError("Request body exceeds maximum allowed size", 413)
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim()
  let parsed: unknown = {}
  if (raw) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new PayloadError("Invalid JSON request payload", 400)
    }
  }
  try {
    return Schema.decodeUnknownSync(schema)(parsed)
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Validation error"
    throw new PayloadError(`Invalid input: ${redactSensitiveText(msg)}`, 400)
  }
}

function sendJson(res: ServerResponse, status: number, data: unknown, extraHeaders?: Record<string, string>) {
  applySecurityHeaders(res)
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value)
  }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(data))
}

function sendError(res: ServerResponse, error: unknown, fallbackStatus = 500) {
  if (error instanceof PayloadError) {
    sendJson(res, error.status, { error: redactSensitiveText(error.message) })
    return
  }
  if (error instanceof ClientError) {
    const causeObj = error.cause as { readonly status?: number; readonly message?: string } | undefined
    const status =
      typeof causeObj?.status === "number" && causeObj.status >= 400 && causeObj.status < 600 ? causeObj.status : 502
    const detail = causeObj?.message && causeObj.message.trim() ? causeObj.message : error.message
    const message = redactSensitiveText(detail || "Backend request failed")
    sendJson(res, status, { error: message })
    return
  }
  const errObj = error as { readonly status?: number; readonly message?: string; readonly _tag?: string }
  const status =
    typeof errObj?.status === "number" && errObj.status >= 400 && errObj.status < 600
      ? errObj.status
      : errObj?._tag === "InvalidRequestError"
        ? 400
        : errObj?._tag === "IntegrationNotFoundError" ||
            errObj?._tag === "IntegrationMethodNotFoundError" ||
            errObj?._tag === "IntegrationAttemptNotFoundError" ||
            errObj?._tag === "PoolAccountNotFoundError"
          ? 404
          : fallbackStatus
  const message = redactSensitiveText(errObj?.message ?? "Unexpected dashboard error")
  sendJson(res, status, { error: message })
}

async function tryOpenExternalBrowser(url: string): Promise<{ readonly opened: boolean; readonly error?: string }> {
  const parsed = URL.canParse(url) ? new URL(url) : undefined
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return { opened: false, error: "Authorization URL must use http or https" }
  }
  if (
    process.env.SANSCODE_DISABLE_BROWSER_OPEN === "true" ||
    process.env.SANSCODE_DISABLE_BROWSER_OPEN === "1" ||
    process.env.NODE_ENV === "test"
  ) {
    return { opened: false }
  }
  try {
    await Promise.race([
      openUrl(parsed.href),
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("Browser opener timed out")), 2_000)),
    ])
    return { opened: true }
  } catch (error) {
    return {
      opened: false,
      error: redactSensitiveText(error instanceof Error ? error.message : String(error)),
    }
  }
}

export async function startControlCenterServer(options: ControlCenterOptions): Promise<ControlCenterHandle> {
  const host = CONTROL_CENTER_HOST
  const port = options.port ?? CONTROL_CENTER_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid Control Center port: ${String(port)}`)
  }

  const security = new DashboardSecurityGuard(port)
  const bridge = new ControlCenterBridge({
    endpoint: options.endpoint,
    port,
    directory: options.directory,
    paths: options.paths,
  })
  const assets = options.assets ?? {
    html: CONTROL_CENTER_HTML,
    css: CONTROL_CENTER_CSS,
    js: CONTROL_CENTER_JS,
  }

  const wss = new WebSocketServer({ noServer: true }) as ControlWsServer
  const wsClients = new Set<ControlWsClient>()
  const sseClients = new Set<ServerResponse>()
  let stopping = false

  const unsubBridge = bridge.subscribe((msg: DashboardWsMessage) => {
    const encoded = JSON.stringify(msg)
    for (const ws of wsClients) {
      if (ws.readyState === WS_OPEN) {
        ws.send(encoded)
      }
    }
    const ssePayload = `event: ${msg.type}\ndata: ${encoded}\n\n`
    for (const res of sseClients) {
      if (!res.writableEnded) {
        res.write(ssePayload)
      }
    }
  })

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((error) => {
      if (!res.headersSent) sendError(res, error)
      else res.end()
    })
  })

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`)
    if (stopping || url.pathname !== "/ws" || !security.validateWebSocketUpgrade(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsClients.add(ws)
      ws.on("close", () => wsClients.delete(ws))
      ws.on("error", () => wsClients.delete(ws))
      void bridge
        .fetchSnapshot()
        .then((snapshot) => {
          if (ws.readyState === WS_OPEN) {
            ws.send(JSON.stringify({ type: "snapshot", data: snapshot } satisfies DashboardWsMessage))
          }
        })
        .catch(() => {})
    })
  })

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
    if (stopping) {
      sendJson(res, 503, { error: "Control Center is shutting down" })
      return
    }
    const check = security.validateRequest(req)
    if (!check.ok) {
      sendJson(res, check.status, { error: check.error })
      return
    }

    const method = (req.method ?? "GET").toUpperCase()
    const url = new URL(req.url ?? "/", `http://${host}:${port}`)
    const pathname = url.pathname

    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const issued = security.issueSession(req)
      applySecurityHeaders(res, { isHtml: true, port })
      res.setHeader("Set-Cookie", issued.cookieHeader)
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(assets.html)
      return
    }

    if (method === "GET" && pathname === "/assets/styles.css") {
      applySecurityHeaders(res)
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" })
      res.end(assets.css)
      return
    }

    if (method === "GET" && pathname === "/assets/app.js") {
      applySecurityHeaders(res)
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" })
      res.end(assets.js)
      return
    }

    if (method === "GET" && pathname === "/api/dashboard/handshake") {
      const issued = security.issueSession(req)
      let publicMode = false
      let version = options.version ?? "unknown"
      try {
        const info = await bridge.client.server.info({ signal: AbortSignal.timeout(3_000) })
        publicMode = info.capabilities?.publicMode === true
        version = info.version ?? version
      } catch {
        // Keep defaults if backend info probe fails transiently during startup.
      }
      const payload: DashboardHandshake = {
        csrfToken: issued.csrfToken,
        version,
        controlCenterUrl: `http://${host}:${port}`,
        publicMode,
        timestamp: Date.now(),
      }
      sendJson(res, 200, payload, { "Set-Cookie": issued.cookieHeader })
      return
    }

    if (method === "GET" && pathname === "/api/dashboard/state") {
      const daysParam = url.searchParams.get("days")
      const usageDays = daysParam !== null ? Number(daysParam) : undefined
      const snapshot = await bridge.fetchSnapshot({
        usageDays: Number.isFinite(usageDays) ? usageDays : undefined,
      })
      sendJson(res, 200, snapshot)
      return
    }

    if (method === "GET" && pathname === "/api/dashboard/logs") {
      const limitParam = url.searchParams.get("limit")
      const sinceParam = url.searchParams.get("since")
      const logs = await bridge.fetchLogs({
        integrationID: url.searchParams.get("integrationID") ?? undefined,
        accountKey: url.searchParams.get("accountKey") ?? undefined,
        limit: limitParam !== null && Number.isFinite(Number(limitParam)) ? Number(limitParam) : undefined,
        since: sinceParam !== null && Number.isFinite(Number(sinceParam)) ? Number(sinceParam) : undefined,
      })
      sendJson(res, 200, { data: logs })
      return
    }

    if (method === "GET" && pathname === "/api/dashboard/usage") {
      const daysParam = url.searchParams.get("days")
      const all = url.searchParams.get("all") === "1" || daysParam === "0"
      const days = daysParam !== null && Number.isFinite(Number(daysParam)) ? Number(daysParam) : 30
      const usage = await bridge.fetchUsage(all ? { all: true } : { days })
      sendJson(res, 200, { data: usage })
      return
    }

    if (method === "GET" && pathname === "/api/dashboard/events") {
      applySecurityHeaders(res)
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      })
      sseClients.add(res)
      const onClose = () => sseClients.delete(res)
      req.on("close", onClose)
      res.on("close", onClose)
      void bridge
        .fetchSnapshot()
        .then((snapshot) => {
          if (!res.writableEnded) {
            const msg: DashboardWsMessage = { type: "snapshot", data: snapshot }
            res.write(`event: snapshot\ndata: ${JSON.stringify(msg)}\n\n`)
          }
        })
        .catch(() => {})
      return
    }

    if (method === "POST" && pathname === "/api/dashboard/accounts/connect/key") {
      const body = await readJsonBody(req, ConnectKeySchema)
      await bridge.connectKey(body)
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === "POST" && pathname === "/api/dashboard/accounts/connect/external") {
      const body = await readJsonBody(req, ConnectExternalSchema)
      await bridge.connectExternal(body)
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === "POST" && pathname === "/api/dashboard/accounts/connect/oauth") {
      const body = await readJsonBody(req, ConnectOAuthSchema)
      const attempt = await bridge.startOAuth(body)
      const browser =
        body.openBrowser === false ? { opened: false } : await tryOpenExternalBrowser(attempt.url)
      sendJson(res, 200, {
        data: attempt,
        browserOpened: browser.opened,
        ...(browser.error ? { browserError: browser.error } : {}),
      })
      return
    }

    if (method === "POST" && pathname === "/api/dashboard/open-url") {
      const body = await readJsonBody(req, OpenUrlSchema)
      const browser = await tryOpenExternalBrowser(body.url)
      sendJson(res, 200, {
        ok: true,
        opened: browser.opened,
        ...(browser.error ? { error: browser.error } : {}),
      })
      return
    }

    const oauthMatch = /^\/api\/dashboard\/accounts\/connect\/oauth\/([^/]+)\/([^/]+)(?:\/(complete|cancel))?$/.exec(
      pathname,
    )
    if (oauthMatch) {
      const integrationID = decodeURIComponent(oauthMatch[1]!)
      const attemptID = decodeURIComponent(oauthMatch[2]!)
      const action = oauthMatch[3]
      if (method === "GET" && !action) {
        const status = await bridge.oauthStatus(integrationID, attemptID)
        if (status.data.status === "complete") {
          await bridge.refreshAccounts().catch(() => {})
        }
        sendJson(res, 200, status)
        return
      }
      if (method === "POST" && action === "complete") {
        const body = await readJsonBody(req, OAuthCompleteSchema)
        await bridge.completeOAuth(integrationID, attemptID, body.code)
        sendJson(res, 200, { ok: true })
        return
      }
      if (method === "POST" && action === "cancel") {
        await bridge.cancelOAuth(integrationID, attemptID)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    if (method === "POST" && pathname === "/api/dashboard/accounts/connect/command") {
      const body = await readJsonBody(req, ConnectCommandSchema)
      const attempt = await bridge.startCommand(body)
      sendJson(res, 200, { data: attempt })
      return
    }

    const cmdMatch = /^\/api\/dashboard\/accounts\/connect\/command\/([^/]+)\/([^/]+)(?:\/(cancel))?$/.exec(pathname)
    if (cmdMatch) {
      const integrationID = decodeURIComponent(cmdMatch[1]!)
      const attemptID = decodeURIComponent(cmdMatch[2]!)
      const action = cmdMatch[3]
      if (method === "GET" && !action) {
        const status = await bridge.commandStatus(integrationID, attemptID)
        if (status.data.status === "complete") {
          await bridge.refreshAccounts().catch(() => {})
        }
        sendJson(res, 200, status)
        return
      }
      if (method === "POST" && action === "cancel") {
        await bridge.cancelCommand(integrationID, attemptID)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    if (method === "POST" && pathname === "/api/dashboard/accounts/refresh") {
      const snapshot = await bridge.refreshAccounts()
      sendJson(res, 200, { ok: true, data: snapshot })
      return
    }

    const accountResetMatch = /^\/api\/dashboard\/accounts\/([^/]+)\/reset-cooldown$/.exec(pathname)
    if (method === "POST" && accountResetMatch) {
      const integrationID = decodeURIComponent(accountResetMatch[1]!)
      const body = await readJsonBody(req, ResetCooldownSchema)
      await bridge.resetCooldownSafe({
        integrationID,
        accountKey: body.accountKey,
      })
      sendJson(res, 200, { ok: true })
      return
    }

    const accountItemMatch = /^\/api\/dashboard\/accounts\/([^/]+)$/.exec(pathname)
    if (accountItemMatch) {
      const integrationID = decodeURIComponent(accountItemMatch[1]!)
      if (method === "PATCH") {
        const body = await readJsonBody(req, UpdateAccountSchema)
        const updated = await bridge.updateAccount({
          integrationID,
          ...body,
        })
        sendJson(res, 200, { ok: true, data: updated })
        return
      }
      if (method === "DELETE") {
        const body = await readJsonBody(req, RemoveAccountSchema)
        await bridge.removeAccount(body.credentialID)
        sendJson(res, 200, { ok: true })
        return
      }
    }

    if (method === "POST" && pathname === "/api/dashboard/pool/strategy") {
      const body = await readJsonBody(req, SetStrategySchema)
      await bridge.setPoolStrategy(body)
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === "POST" && pathname === "/api/dashboard/pool/reset") {
      const body = await readJsonBody(req, ResetCooldownSchema)
      await bridge.resetCooldownSafe(body)
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === "PATCH" && pathname === "/api/dashboard/settings") {
      const body = await readJsonBody(req, UpdateSettingsSchema)
      if (body.defaultStrategy) {
        await bridge.setPoolStrategy({ strategy: body.defaultStrategy })
      }
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === "GET" && pathname === "/api/dashboard/models") {
      const providerID = url.searchParams.get("providerID") ?? undefined
      const incParam = url.searchParams.get("includeDisconnected")
      const includeDisconnected = incParam === "1" || incParam === "true"
      const models = await bridge.fetchModels({ providerID, includeDisconnected })
      sendJson(res, 200, { data: models })
      return
    }

    if (method === "POST" && pathname === "/api/dashboard/models/probe") {
      const body = await readJsonBody(req, ProbeModelsSchema)
      const result = await bridge.probeModels(body)
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === "POST" && pathname === "/api/dashboard/models/default") {
      const body = await readJsonBody(req, SelectDefaultModelSchema)
      const summary = await bridge.selectDefaultModel(body)
      sendJson(res, 200, { ok: true, data: summary })
      return
    }

    sendJson(res, 404, { error: "Control Center endpoint not found" })
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening)
      if (error.code === "EADDRINUSE") {
        reject(
          new Error(
            `Failed to bind SansCode Local Control Center at http://${host}:${port}: port ${port} is already in use. Stop the process using port ${port} and retry.`,
            { cause: error },
          ),
        )
        return
      }
      reject(
        new Error(
          `Failed to start SansCode Local Control Center at http://${host}:${port}: ${error.message}`,
          { cause: error },
        ),
      )
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen({ host, port, exclusive: true })
  })

  bridge.startEventSync()

  const bound = server.address()
  const actualPort = typeof bound === "object" && bound ? bound.port : port

  return {
    url: `http://${host}:${actualPort}`,
    host,
    port: actualPort,
    stop: async () => {
      if (stopping) return
      stopping = true
      unsubBridge()
      await bridge.stop()
      for (const res of sseClients) {
        try {
          res.end()
        } catch {}
      }
      sseClients.clear()
      for (const ws of wsClients) {
        try {
          ws.close(1001, "Control Center shutting down")
        } catch {}
      }
      wsClients.clear()
      await new Promise<void>((resolve) => {
        try {
          wss.close(() => resolve())
        } catch {
          resolve()
        }
      })
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    },
  }
}
