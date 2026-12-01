export * as PublicConfig from "./public-config.js"

import { makeGlobalNode } from "./effect/app-node.js"
import { Global } from "./global.js"
import { Context, Effect, Layer, Result, Schema } from "effect"
import fs from "node:fs/promises"
import path from "node:path"

export const CONFIG_FILENAME = "public.json"
export const KEYS_FILENAME = "public-keys.json"

export const ModelSpec = Schema.Struct({
  name: Schema.optional(Schema.String),
  context: Schema.optional(Schema.Number),
  output: Schema.optional(Schema.Number),
  tools: Schema.optional(Schema.Boolean),
  reasoning: Schema.optional(Schema.Boolean),
})
export type ModelSpec = typeof ModelSpec.Type

export const ProviderSpec = Schema.Struct({
  name: Schema.optional(Schema.String),
  package: Schema.optional(Schema.String),
  baseURL: Schema.String,
  enabled: Schema.optional(Schema.Boolean),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  models: Schema.optional(Schema.Record(Schema.String, ModelSpec)),
  options: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
})
export type ProviderSpec = typeof ProviderSpec.Type

export const Data = Schema.Struct({
  defaultModel: Schema.optional(Schema.String),
  stripMetadata: Schema.optional(Schema.Boolean),
  stripAttribution: Schema.optional(Schema.Boolean),
  providers: Schema.optional(Schema.Record(Schema.String, ProviderSpec)),
})
export type Data = typeof Data.Type

const KeyStore = Schema.Record(Schema.String, Schema.String)
const decodeData = Schema.decodeUnknownResult(Schema.fromJsonString(Data))
const decodeKeyStore = Schema.decodeUnknownResult(Schema.fromJsonString(KeyStore))

export class InvalidError extends Schema.TaggedError<InvalidError>()("PublicConfig.InvalidError", {
  path: Schema.String,
  issue: Schema.String,
}) {
  override get message() {
    return `Invalid public config at ${this.path}: ${this.issue}`
  }
}

export interface Snapshot {
  readonly configFile: string
  readonly keysFile: string
  readonly config: Data
  readonly keys: ReadonlyMap<string, string>
  readonly keyConfigured: Record<string, boolean>
}

export interface RedactedSnapshot {
  readonly configFile: string
  readonly keysFile: string
  readonly config: Data
  readonly keyConfigured: Record<string, boolean>
}

const SECRET_KEY_PATTERN = /(?:api.?key|secret|password|token$|authorization$|cookie$|credential|private.?key)/i
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export const validateProviderID = Effect.fnUntraced(function* (providerID: string) {
  if (!PROVIDER_ID_PATTERN.test(providerID)) {
    return yield* new InvalidError({
      path: CONFIG_FILENAME,
      issue: `Invalid provider ID "${providerID}". Use letters, numbers, ".", "_", or "-".`,
    })
  }
})

export const validateBaseURL = Effect.fnUntraced(function* (baseURL: string) {
  if (!URL.canParse(baseURL)) {
    return yield* new InvalidError({
      path: CONFIG_FILENAME,
      issue: `Invalid base URL "${baseURL}". Expected http:// or https:// URL.`,
    })
  }
  const url = new URL(baseURL)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return yield* new InvalidError({
      path: CONFIG_FILENAME,
      issue: `Unsupported URL protocol "${url.protocol}". Expected http: or https:.`,
    })
  }
})

export function redactValue(value: unknown, insideHeaders = false): unknown {
  if (Array.isArray(value)) return value.map((item) => redactValue(item, insideHeaders))
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (typeof item === "string" && (insideHeaders || SECRET_KEY_PATTERN.test(key))) {
        return [key, "***"]
      }
      if (typeof item === "string" && /^https?:\/\//i.test(item)) {
        if (!URL.canParse(item)) return [key, "***"]
        const url = new URL(item)
        if (url.username || url.password || [...url.searchParams.keys()].some((k) => SECRET_KEY_PATTERN.test(k))) {
          return [key, "***"]
        }
      }
      return [key, redactValue(item, insideHeaders || key.toLowerCase() === "headers")]
    }),
  )
}

export function paths(configDir: string) {
  return {
    configFile: path.join(configDir, CONFIG_FILENAME),
    keysFile: path.join(configDir, KEYS_FILENAME),
  }
}

const readOptionalFile = Effect.fnUntraced(function* (file: string) {
  return yield* Effect.tryPromise({
    try: async () => {
      try {
        return await fs.readFile(file, "utf8")
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
          return undefined
        }
        throw error
      }
    },
    catch: (cause) =>
      new InvalidError({
        path: file,
        issue: cause instanceof Error ? cause.message : String(cause),
      }),
  })
})

const writePrivateJson = Effect.fnUntraced(function* (configDir: string, file: string, data: unknown, mode: number) {
  yield* Effect.tryPromise({
    try: async () => {
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(file, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode })
      try {
        await fs.chmod(file, mode)
      } catch {
        // chmod is best-effort on filesystems without POSIX permissions.
      }
    },
    catch: (cause) =>
      new InvalidError({
        path: file,
        issue: cause instanceof Error ? cause.message : String(cause),
      }),
  })
})

export const readRaw = Effect.fn("PublicConfig.readRaw")(function* (configDir: string) {
  const { configFile, keysFile } = paths(configDir)
  const [configText, keysText] = yield* Effect.all([readOptionalFile(configFile), readOptionalFile(keysFile)])

  let config: Data = {}
  if (configText !== undefined && configText.trim() !== "") {
    const parsed = decodeData(configText, { errors: "all" })
    if (Result.isFailure(parsed)) {
      return yield* new InvalidError({ path: configFile, issue: String(parsed.failure) })
    }
    config = parsed.success
  }

  const keys = new Map<string, string>()
  if (keysText !== undefined && keysText.trim() !== "") {
    const parsedKeys = decodeKeyStore(keysText, { errors: "all" })
    if (Result.isFailure(parsedKeys)) {
      return yield* new InvalidError({ path: keysFile, issue: String(parsedKeys.failure) })
    }
    for (const [id, secret] of Object.entries(parsedKeys.success)) {
      if (secret.trim()) keys.set(id, secret)
    }
  }

  const keyConfigured: Record<string, boolean> = {}
  for (const id of Object.keys(config.providers ?? {})) {
    keyConfigured[id] = keys.has(id)
  }
  for (const id of keys.keys()) {
    keyConfigured[id] = true
  }

  return {
    configFile,
    keysFile,
    config,
    keys,
    keyConfigured,
  } satisfies Snapshot
})

export const readRedacted = Effect.fn("PublicConfig.readRedacted")(function* (configDir: string) {
  const snapshot = yield* readRaw(configDir)
  return {
    configFile: snapshot.configFile,
    keysFile: snapshot.keysFile,
    config: redactValue(snapshot.config) as Data,
    keyConfigured: snapshot.keyConfigured,
  } satisfies RedactedSnapshot
})

export const upsertProvider = Effect.fn("PublicConfig.upsertProvider")(function* (
  configDir: string,
  input: {
    readonly id: string
    readonly name?: string
    readonly package?: string
    readonly baseURL: string
    readonly enabled?: boolean
    readonly headers?: Readonly<Record<string, string>>
    readonly models?: Readonly<Record<string, ModelSpec>>
    readonly options?: Readonly<Record<string, unknown>>
  },
) {
  yield* validateProviderID(input.id)
  yield* validateBaseURL(input.baseURL)
  const snapshot = yield* readRaw(configDir)
  const existing = snapshot.config.providers?.[input.id]
  const nextProvider: ProviderSpec = {
    ...(existing ?? {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.package !== undefined
      ? { package: input.package }
      : existing?.package
        ? { package: existing.package }
        : { package: "@opencode/ai/providers/openai-compatible" }),
    baseURL: input.baseURL,
    enabled: input.enabled ?? existing?.enabled ?? true,
    ...(input.headers !== undefined ? { headers: { ...(existing?.headers ?? {}), ...input.headers } } : {}),
    ...(input.models !== undefined ? { models: { ...(existing?.models ?? {}), ...input.models } } : {}),
    ...(input.options !== undefined ? { options: { ...(existing?.options ?? {}), ...input.options } } : {}),
  }
  const next: Data = {
    ...snapshot.config,
    providers: {
      ...(snapshot.config.providers ?? {}),
      [input.id]: nextProvider,
    },
  }
  yield* writePrivateJson(configDir, snapshot.configFile, next, 0o644)
  return yield* readRedacted(configDir)
})

export const removeProvider = Effect.fn("PublicConfig.removeProvider")(function* (
  configDir: string,
  providerID: string,
  options: { readonly removeKey?: boolean } = {},
) {
  const snapshot = yield* readRaw(configDir)
  const providers = { ...(snapshot.config.providers ?? {}) }
  const existed = providerID in providers
  delete providers[providerID]
  const next: Data = {
    ...snapshot.config,
    providers: Object.keys(providers).length > 0 ? providers : undefined,
  }
  yield* writePrivateJson(configDir, snapshot.configFile, next, 0o644)
  if (options.removeKey && snapshot.keys.has(providerID)) {
    yield* removeKey(configDir, providerID)
  }
  return { removed: existed, snapshot: yield* readRedacted(configDir) }
})

export const setSettings = Effect.fn("PublicConfig.setSettings")(function* (
  configDir: string,
  patch: {
    readonly defaultModel?: string | null
    readonly stripMetadata?: boolean
    readonly stripAttribution?: boolean
  },
) {
  const snapshot = yield* readRaw(configDir)
  const next: Data = {
    ...snapshot.config,
    ...(patch.defaultModel === null
      ? { defaultModel: undefined }
      : patch.defaultModel !== undefined
        ? { defaultModel: patch.defaultModel }
        : {}),
    ...(patch.stripMetadata !== undefined ? { stripMetadata: patch.stripMetadata } : {}),
    ...(patch.stripAttribution !== undefined ? { stripAttribution: patch.stripAttribution } : {}),
  }
  yield* writePrivateJson(configDir, snapshot.configFile, next, 0o644)
  return yield* readRedacted(configDir)
})

export const setKey = Effect.fn("PublicConfig.setKey")(function* (
  configDir: string,
  providerID: string,
  apiKey: string,
) {
  yield* validateProviderID(providerID)
  const trimmed = apiKey.trim()
  if (!trimmed) {
    return yield* new InvalidError({ path: KEYS_FILENAME, issue: "API key cannot be empty." })
  }
  const snapshot = yield* readRaw(configDir)
  const nextKeys = Object.fromEntries(snapshot.keys)
  nextKeys[providerID] = trimmed
  yield* writePrivateJson(configDir, snapshot.keysFile, nextKeys, 0o600)
  return yield* readRedacted(configDir)
})

export const removeKey = Effect.fn("PublicConfig.removeKey")(function* (configDir: string, providerID: string) {
  const snapshot = yield* readRaw(configDir)
  const existed = snapshot.keys.has(providerID)
  const nextKeys = Object.fromEntries([...snapshot.keys.entries()].filter(([id]) => id !== providerID))
  yield* writePrivateJson(configDir, snapshot.keysFile, nextKeys, 0o600)
  return { removed: existed, snapshot: yield* readRedacted(configDir) }
})

export interface Interface {
  readonly paths: () => { readonly configFile: string; readonly keysFile: string }
  readonly load: () => Effect.Effect<Snapshot, InvalidError>
  readonly redacted: () => Effect.Effect<RedactedSnapshot, InvalidError>
  readonly upsertProvider: (input: {
    readonly id: string
    readonly name?: string
    readonly package?: string
    readonly baseURL: string
    readonly enabled?: boolean
    readonly headers?: Readonly<Record<string, string>>
    readonly models?: Readonly<Record<string, ModelSpec>>
    readonly options?: Readonly<Record<string, unknown>>
  }) => Effect.Effect<RedactedSnapshot, InvalidError>
  readonly removeProvider: (
    providerID: string,
    options?: { readonly removeKey?: boolean },
  ) => Effect.Effect<{ readonly removed: boolean; readonly snapshot: RedactedSnapshot }, InvalidError>
  readonly setSettings: (patch: {
    readonly defaultModel?: string | null
    readonly stripMetadata?: boolean
    readonly stripAttribution?: boolean
  }) => Effect.Effect<RedactedSnapshot, InvalidError>
  readonly setKey: (providerID: string, apiKey: string) => Effect.Effect<RedactedSnapshot, InvalidError>
  readonly removeKey: (
    providerID: string,
  ) => Effect.Effect<{ readonly removed: boolean; readonly snapshot: RedactedSnapshot }, InvalidError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PublicConfig") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    return Service.of({
      paths: () => paths(global.config),
      load: () => readRaw(global.config),
      redacted: () => readRedacted(global.config),
      upsertProvider: (input) => upsertProvider(global.config, input),
      removeProvider: (providerID, options) => removeProvider(global.config, providerID, options),
      setSettings: (patch) => setSettings(global.config, patch),
      setKey: (providerID, apiKey) => setKey(global.config, providerID, apiKey),
      removeKey: (providerID) => removeKey(global.config, providerID),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Global.node],
})
