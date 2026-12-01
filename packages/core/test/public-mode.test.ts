import { describe, expect } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { IntegrationPool } from "@opencode/core/integration/pool"
import { IntegrationPoolState } from "@opencode/core/integration/pool-state"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { PublicConfig } from "@opencode/core/public-config"
import { PublicMode } from "@opencode/core/public-mode"
import { OpenRouterPlugin } from "@opencode/core/plugin/provider/attribution"
import { OpencodePlugin } from "@opencode/core/plugin/provider/opencode"
import { PublicProviderPlugin } from "@opencode/core/plugin/provider/public"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AbsolutePath } from "@opencode/core/schema"
import { Credential as CredentialSchema } from "@opencode/schema/credential"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { withEnv } from "./fixture/env"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { makePluginTestLayer } from "./plugin/fixture"

const openai = Integration.ID.make("openai")
const testLocation = location({ directory: AbsolutePath.make("/public-mode-test") })

describe("PublicMode & PublicConfig", () => {
  it.live("isolates Credential.Service, Integration env auto-connect, and IntegrationPool without mutating DB", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("sanscode-public-cred-")
      const dbPath = path.join(tmp.path, "sanscode.db")
      const nodes = LayerNode.group([
        Global.node,
        Database.node,
        Credential.node,
        Bus.node,
        KV.node,
        Location.node,
        Integration.node,
        IntegrationPoolState.node,
        IntegrationPool.node,
        PublicMode.node,
      ])

      const baseReplacements = [
        Global.node.replace(Global.layerWith({ data: tmp.path, config: tmp.path, state: tmp.path })),
        Database.node.replace(Database.configured({ path: dbPath })),
        Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(testLocation))),
      ]

      // 1. Seed a saved user credential in account mode.
      const savedID = yield* Effect.gen(function* () {
        const credentials = yield* Credential.Service
        const created = yield* credentials.create({
          integrationID: openai,
          label: "Saved-Work",
          value: CredentialSchema.Key.make({ type: "key", key: "sk-saved-account-secret" }),
        })
        expect((yield* credentials.all()).length).toBe(1)
        return created.id
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(nodes, [...baseReplacements, PublicMode.node.replace(PublicMode.configured(false))]),
        ),
      )

      // 2. Boot in PublicMode against the SAME database file and ambient env API key.
      yield* withEnv({ OPENAI_API_KEY: "sk-ambient-env-secret" }, () =>
        Effect.gen(function* () {
          const publicMode = yield* PublicMode.Service
          expect(publicMode.enabled).toBe(true)

          const credentials = yield* Credential.Service
          expect(yield* credentials.all()).toEqual([])
          expect(yield* credentials.list(openai)).toEqual([])
          expect(yield* credentials.get(savedID)).toBeUndefined()

          const createExit = yield* credentials
            .create({
              integrationID: openai,
              label: "Should-Fail",
              value: CredentialSchema.Key.make({ type: "key", key: "sk-nope" }),
            })
            .pipe(Effect.exit)
          expect(Exit.isFailure(createExit)).toBe(true)

          const integrations = yield* Integration.Service
          yield* integrations.transform((editor) => {
            editor.method.update({ integrationID: openai, method: { type: "env", names: ["OPENAI_API_KEY"] } })
            editor.method.update({ integrationID: openai, method: { type: "key", label: "API Key" } })
          })
          expect((yield* integrations.get(openai))?.connections ?? []).toEqual([])
          expect(yield* integrations.connection.active(openai)).toBeUndefined()

          const oauthExit = yield* integrations.oauth
            .connect({ integrationID: openai, methodID: Integration.MethodID.make("chatgpt-browser") })
            .pipe(Effect.exit)
          expect(Exit.isFailure(oauthExit)).toBe(true)

          const pool = yield* IntegrationPool.Service
          const overview = yield* pool.overview()
          expect(overview.totalAccounts).toBe(0)
          expect(overview.pools).toEqual([])
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(nodes, [...baseReplacements, PublicMode.node.replace(PublicMode.configured(true))]),
          ),
        ),
      )

      // 3. Re-open account mode and confirm the saved DB account remained intact.
      yield* Effect.gen(function* () {
        const credentials = yield* Credential.Service
        const list = yield* credentials.all()
        expect(list.length).toBe(1)
        expect(list[0]?.id).toBe(savedID)
        expect(list[0]?.label).toBe("Saved-Work")
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(nodes, [...baseReplacements, PublicMode.node.replace(PublicMode.configured(false))]),
        ),
      )
    }),
  )

  it.live("stores independent public config and 0600 keys cleanly with redaction", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("sanscode-public-cfg-")
      const keySecret = "sk-public-backend-secret-12345"

      yield* PublicConfig.upsertProvider(tmp.path, {
        id: "anon-gateway",
        name: "Anon Gateway",
        baseURL: "https://example.invalid/v1",
        headers: {
          "X-Custom-Header": "plain",
          Authorization: "Bearer header-secret-999",
        },
        models: {
          "free-model": { name: "Free Model", context: 32_000 },
        },
      })
      yield* PublicConfig.setKey(tmp.path, "anon-gateway", keySecret)
      yield* PublicConfig.setSettings(tmp.path, {
        defaultModel: "anon-gateway/free-model",
        stripMetadata: true,
        stripAttribution: true,
      })

      const redacted = yield* PublicConfig.readRedacted(tmp.path)
      expect(redacted.keyConfigured["anon-gateway"]).toBe(true)
      expect(redacted.config.defaultModel).toBe("anon-gateway/free-model")
      expect(redacted.config.providers?.["anon-gateway"]?.headers?.["X-Custom-Header"]).toBe("***")
      expect(redacted.config.providers?.["anon-gateway"]?.headers?.["Authorization"]).toBe("***")
      expect(JSON.stringify(redacted)).not.toContain(keySecret)
      expect(JSON.stringify(redacted)).not.toContain("header-secret-999")

      const raw = yield* PublicConfig.readRaw(tmp.path)
      expect(raw.keys.get("anon-gateway")).toBe(keySecret)

      if (process.platform !== "win32") {
        const stat = yield* Effect.promise(() => fs.stat(raw.keysFile))
        expect(stat.mode & 0o777).toBe(0o600)
      }
    }),
  )

  it.live("registers public providers, strips old config secrets, and omits attribution/OPENCODE_API_KEY in PublicMode", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("sanscode-public-plugin-")
      const cfgDir = path.join(tmp.path, "cfg")
      const workDir = path.join(tmp.path, "work")
      yield* Effect.promise(() => fs.mkdir(cfgDir, { recursive: true }))
      yield* Effect.promise(() => fs.mkdir(workDir, { recursive: true }))

      // Write an old normal config file carrying a credential to prove PublicMode strips it.
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(workDir, "sanscode.json"),
          JSON.stringify({
            providers: {
              openrouter: {
                settings: { apiKey: "sk-old-openrouter-secret" },
                headers: { Authorization: "Bearer old-header-secret" },
              },
            },
          }),
        ),
      )

      // Write independent public config + key.
      yield* PublicConfig.upsertProvider(cfgDir, {
        id: "public-anon",
        name: "Public Anon",
        baseURL: "http://127.0.0.1:49999/v1",
        models: { "anon-1": { name: "Anon 1" } },
      })
      yield* PublicConfig.upsertProvider(cfgDir, {
        id: "public-keyed",
        name: "Public Keyed",
        baseURL: "http://127.0.0.1:49998/v1",
        models: { "keyed-1": { name: "Keyed 1" } },
      })
      yield* PublicConfig.setKey(cfgDir, "public-keyed", "sk-independent-public-key")

      const testLayer = makePluginTestLayer(undefined, undefined, [
        Global.node.replace(Global.layerWith({ data: tmp.path, config: cfgDir, state: tmp.path })),
        Config.node.replace(Config.configured({ file: path.join(workDir, "sanscode.json"), project: false })),
        PublicMode.node.replace(PublicMode.configured(true)),
      ])

      yield* withEnv({ OPENCODE_API_KEY: "sk-opencode-env-secret-ignored" }, () =>
        Effect.gen(function* () {
          const cfg = yield* Config.Service
          const entries = yield* cfg.entries()
          const configJson = JSON.stringify(entries)
          expect(configJson).not.toContain("sk-old-openrouter-secret")
          expect(configJson).not.toContain("old-header-secret")

          const plugin = yield* Plugin.Service
          const host = yield* PluginHost.make(plugin, "test-public")
          yield* PublicProviderPlugin.effect(host)
          yield* OpencodePlugin.effect(host)
          yield* OpenRouterPlugin.effect(host)

          const providers = yield* Provider.Service
          const anon = yield* providers.get(Provider.ID.make("public-anon"))
          expect(anon).toBeDefined()
          expect(anon?.activation).toBe("enabled")
          expect(anon?.settings?.apiKey).toBeUndefined()
          expect(anon?.settings?.baseURL).toBe("http://127.0.0.1:49999/v1")

          const keyed = yield* providers.get(Provider.ID.make("public-keyed"))
          expect(keyed).toBeDefined()
          expect(keyed?.settings?.apiKey).toBe("sk-independent-public-key")

          const models = yield* Model.Service
          expect(yield* models.get(Provider.ID.make("public-anon"), Model.ID.make("anon-1"))).toBeDefined()
          expect(yield* models.get(Provider.ID.make("public-keyed"), Model.ID.make("keyed-1"))).toBeDefined()

          // Attribution plugin must not add HTTP-Referer / X-Title in PublicMode.
          const openrouter = yield* providers.get(Provider.ID.openrouter)
          expect(openrouter?.headers?.["HTTP-Referer"]).toBeUndefined()
          expect(openrouter?.headers?.["X-Title"]).toBeUndefined()

          // Opencode plugin must stay strictly in anonymous "public" tier and ignore OPENCODE_API_KEY env.
          const opencode = yield* providers.get(Provider.ID.opencode)
          if (opencode) {
            expect(opencode.settings?.apiKey).toBe("public")
          }
        }).pipe(Effect.provide(testLayer)),
      )
    }),
  )
})
