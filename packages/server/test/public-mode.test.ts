import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import fs from "node:fs/promises"
import path from "node:path"
import { PublicConfig } from "@opencode/core/public-config"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"
import { pluginsLoaded } from "./fixture/routes"

it.live("public mode isolates server credentials, preserves saved DB accounts, and serves independent public providers", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("sanscode-public-server-")
    const dbPath = path.join(tmp.path, "sanscode-test.db")
    const cfgDir = path.join(tmp.path, "cfg")
    const projDir = path.join(tmp.path, "proj")
    yield* Effect.promise(() => fs.mkdir(cfgDir, { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(projDir, { recursive: true }))

    const makeServer = (isPublic: boolean) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(
          createRoutes({
            password: "secret",
            public: isPublic,
            database: { path: dbPath },
            models: { fetch: false },
            fs: { filewatcher: false },
            config: {
              directory: cfgDir,
              project: false,
            },
          }).pipe(Layer.provide(HttpServer.layerServices)),
        )
        const handler = Context.get(context, HttpRouter.HttpRouter)
          .asHttpEffect()
          .pipe(HttpEffect.toWebHandlerWith(context))

        const request = (method: "GET" | "POST" | "DELETE", route: string, body?: unknown) =>
          Effect.promise(async (signal) => {
            const url = new URL(route, "http://sanscode.local")
            url.searchParams.set("location[directory]", projDir)
            const response = await handler(
              new Request(url, {
                method,
                headers: {
                  authorization: `Basic ${btoa("opencode:secret")}`,
                  ...(body === undefined ? {} : { "content-type": "application/json" }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal,
              }),
            )
            const raw = response.status === 204 ? undefined : await response.text()
            return {
              status: response.status,
              raw,
              body: raw ? JSON.parse(raw) : undefined,
            }
          })

        yield* pluginsLoaded(context, projDir)
        return { request }
      })

    // 1. Account mode: store an API key credential in DB.
    const savedSecret = "sk-user-account-keep-intact-123"
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer(false)
        const info = yield* server.request("GET", "/api/info")
        expect(info.status).toBe(200)
        expect(info.body.capabilities?.publicMode).toBe(false)

        const added = yield* server.request("POST", "/api/credential", {
          integrationID: "openai",
          label: "Personal Account",
          value: { type: "key", key: savedSecret },
        })
        expect(added.status).toBe(200)
      }),
    )

    // Configure an independent public provider before starting public server.
    yield* PublicConfig.upsertProvider(cfgDir, {
      id: "public-local",
      name: "Public Local",
      baseURL: "http://127.0.0.1:49123/v1",
      models: { "local-anon": { name: "Local Anon" } },
    })

    // 2. Public mode against same DB & config dir: accounts hidden & writes blocked, public provider enabled.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer(true)
        const info = yield* server.request("GET", "/api/info")
        expect(info.status).toBe(200)
        expect(info.body.capabilities?.publicMode).toBe(true)

        const creds = yield* server.request("GET", "/api/credential")
        expect(creds.status).toBe(200)
        expect(creds.body.data).toEqual([])

        const blockCreate = yield* server.request("POST", "/api/credential", {
          integrationID: "openai",
          label: "Blocked",
          value: { type: "key", key: "sk-should-fail" },
        })
        expect(blockCreate.status).toBe(400)

        const blockConnect = yield* server.request("POST", "/api/integration/openai/connect/key", {
          key: "sk-should-fail",
          label: "Blocked",
        })
        expect(blockConnect.status).toBe(400)

        const providers = yield* server.request("GET", "/api/provider")
        expect(providers.status).toBe(200)
        const pub = providers.body.data.find((item: { id: string }) => item.id === "public-local")
        expect(pub).toBeDefined()
        expect(pub.activation).toBe("enabled")

        const models = yield* server.request("GET", "/api/model")
        expect(models.status).toBe(200)
        expect(
          models.body.data.some(
            (m: { providerID: string; id: string }) => m.providerID === "public-local" && m.id === "local-anon",
          ),
        ).toBe(true)
      }),
    )

    // 3. Re-open account mode: saved account is untouched.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeServer(false)
        const creds = yield* server.request("GET", "/api/credential")
        expect(creds.status).toBe(200)
        expect(creds.body.data.length).toBe(1)
        expect(creds.body.data[0].label).toBe("Personal Account")
      }),
    )
  }),
  60_000,
)
