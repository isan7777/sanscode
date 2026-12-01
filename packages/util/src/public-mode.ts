export * as PublicMode from "./public-mode.js"

import { makeGlobalNode } from "./effect/app-node.js"
import { Context, Effect, Layer, Option, Schema } from "effect"

export type Source = "flag" | "env" | "default"

export interface Interface {
  readonly enabled: boolean
  readonly source: Source
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PublicMode") {}

export class DisabledError extends Schema.TaggedError<DisabledError>()("PublicMode.Disabled", {
  operation: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.operation} is disabled in PUBLIC/ANONYMOUS mode: ${this.reason}`
  }
}

function isTruthy(value: string | undefined) {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === "1" || normalized === "true" || normalized === "yes"
}

export function isEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthy(env.SANSCODE_PUBLIC) || isTruthy(env.SANSCODE_ANONYMOUS) || isTruthy(env.OPENCODE_PUBLIC)
}

export function setProcessEnv(enabled: boolean) {
  if (enabled) {
    process.env.SANSCODE_PUBLIC = "1"
    process.env.SANSCODE_ANONYMOUS = "1"
    return
  }
  delete process.env.SANSCODE_PUBLIC
  delete process.env.SANSCODE_ANONYMOUS
  delete process.env.OPENCODE_PUBLIC
}

export function configured(enabled?: boolean) {
  return Layer.sync(Service, () => {
    if (enabled !== undefined) return Service.of({ enabled, source: "flag" })
    const env = isEnvEnabled()
    return Service.of({ enabled: env, source: env ? "env" : "default" })
  })
}

export const layer = configured()

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [],
})

export const isEnabled = Effect.fnUntraced(function* () {
  const service = yield* Effect.serviceOption(Service)
  return Option.isSome(service) ? service.value.enabled : isEnvEnabled()
})

export const current = Effect.fnUntraced(function* () {
  const service = yield* Effect.serviceOption(Service)
  if (Option.isSome(service)) return service.value
  const env = isEnvEnabled()
  return Service.of({ enabled: env, source: env ? "env" : "default" })
})
