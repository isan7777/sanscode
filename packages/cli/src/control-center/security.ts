import crypto from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

export const CONTROL_CENTER_HOST = "127.0.0.1" as const
export const CONTROL_CENTER_PORT = 9999 as const
const SESSION_COOKIE_NAME = "sanscode_cc_sid"
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"])

const SECRET_PARAM_PATTERN = /(api[_-]?key|access[_-]?token|refresh[_-]?token|password|token|key|secret)=([^&\s"']+)/gi
const TOKEN_LITERAL_PATTERN =
  /\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|AQ\.[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?|gh[pou]_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g

/**
 * Masks any sensitive secret patterns in strings before exposing diagnostic errors or log lines to browser UI.
 */
export function redactSensitiveText(input: string | null | undefined): string {
  if (!input) return ""
  return input
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(TOKEN_LITERAL_PATTERN, "[REDACTED]")
    .replace(SECRET_PARAM_PATTERN, "$1=[REDACTED]")
    .trim()
}

export function maskAccountIdentifier(accountKey: string): string {
  if (accountKey.startsWith("credential:")) {
    const id = accountKey.slice(11)
    if (id.length <= 12) return `credential:${id.slice(0, 4)}***`
    return `credential:${id.slice(0, 8)}...${id.slice(-4)}`
  }
  if (accountKey.startsWith("env:")) return accountKey
  return accountKey.length <= 12 ? accountKey : `${accountKey.slice(0, 6)}...${accountKey.slice(-4)}`
}

export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false
  return remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1"
}

export function isAllowedHostHeader(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false
  const normalized = hostHeader.trim().toLowerCase()
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`
}

export function isAllowedOrigin(
  originHeader: string | undefined,
  secFetchSite: string | undefined,
  port: number,
): boolean {
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none" && secFetchSite !== "same-site") {
    return false
  }
  if (!originHeader) return true
  try {
    const parsed = new URL(originHeader)
    if (parsed.protocol !== "http:") return false
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return false
    return parsed.port === String(port)
  } catch {
    return false
  }
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {}
  const result: Record<string, string> = {}
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=")
    if (eq === -1) continue
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (key) result[key] = decodeURIComponent(value)
  }
  return result
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
}

export class DashboardSecurityGuard {
  private readonly secret = crypto.randomBytes(32)
  readonly port: number

  constructor(port: number = CONTROL_CENTER_PORT) {
    this.port = port
  }

  private sign(payload: string): string {
    return crypto.createHmac("sha256", this.secret).update(payload).digest("hex")
  }

  csrfTokenForSession(sessionId: string): string {
    return this.sign(`csrf:${sessionId}`)
  }

  issueSession(req: IncomingMessage): { readonly cookieHeader: string; readonly csrfToken: string } {
    const existing = this.readVerifiedSessionId(req)
    const sessionId = existing ?? crypto.randomBytes(24).toString("base64url")
    const cookieValue = `${sessionId}.${this.sign(`sid:${sessionId}`)}`
    const cookieHeader = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}; HttpOnly; SameSite=Strict; Path=/`
    return { cookieHeader, csrfToken: this.csrfTokenForSession(sessionId) }
  }

  readVerifiedSessionId(req: IncomingMessage): string | undefined {
    const cookies = parseCookies(req.headers.cookie)
    const raw = cookies[SESSION_COOKIE_NAME]
    if (!raw) return undefined
    const dot = raw.lastIndexOf(".")
    if (dot <= 0) return undefined
    const sid = raw.slice(0, dot)
    const sig = raw.slice(dot + 1)
    if (!sid || !sig) return undefined
    const expected = this.sign(`sid:${sid}`)
    return constantTimeEqualHex(sig, expected) ? sid : undefined
  }

  validateRequest(req: IncomingMessage): { readonly ok: true } | { readonly ok: false; readonly status: number; readonly error: string } {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      return { ok: false, status: 403, error: "Forbidden: dashboard accepts loopback connections only." }
    }
    if (!isAllowedHostHeader(req.headers.host, this.port)) {
      return { ok: false, status: 403, error: "Forbidden: invalid Host header for local dashboard." }
    }
    const secFetchSite = typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"] : undefined
    if (!isAllowedOrigin(req.headers.origin, secFetchSite, this.port)) {
      return { ok: false, status: 403, error: "Forbidden: cross-origin dashboard request rejected." }
    }
    const method = (req.method ?? "GET").toUpperCase()
    if (MUTATING_METHODS.has(method)) {
      const sid = this.readVerifiedSessionId(req)
      if (!sid) {
        return { ok: false, status: 401, error: "Dashboard session cookie missing or expired; reload dashboard." }
      }
      const csrfHeader = req.headers["x-sanscode-csrf"]
      const token = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader
      if (!token || !constantTimeEqualHex(token, this.csrfTokenForSession(sid))) {
        return { ok: false, status: 403, error: "CSRF validation failed for mutating dashboard operation." }
      }
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase()
      if (contentType && !contentType.includes("application/json")) {
        return { ok: false, status: 415, error: "Mutating dashboard endpoints require application/json." }
      }
    }
    return { ok: true }
  }

  validateWebSocketUpgrade(req: IncomingMessage): boolean {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) return false
    if (!isAllowedHostHeader(req.headers.host, this.port)) return false
    if (!isAllowedOrigin(req.headers.origin, undefined, this.port)) return false
    return this.readVerifiedSessionId(req) !== undefined
  }
}

export function applySecurityHeaders(res: ServerResponse, options?: { readonly isHtml?: boolean; readonly port?: number }) {
  const port = options?.port ?? CONTROL_CENTER_PORT
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("X-Frame-Options", "DENY")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("Cache-Control", "no-store")
  if (options?.isHtml) {
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
    )
  }
}
