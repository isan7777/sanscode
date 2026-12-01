import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"
import { pluginsLoaded } from "./fixture/routes"

it.live("multi-account pool HTTP endpoints manage accounts, strategies, and reset without exposing secrets", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("sanscode-pool-server-")
    const context = yield* Layer.build(
      createRoutes({
        password: "secret",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        config: {
          directory: tmp.path,
          project: false,
        },
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )

    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))

    const request = (method: "GET" | "POST" | "PATCH", route: string, body?: unknown) =>
      Effect.promise(async (signal) => {
        const url = new URL(route, "http://sanscode.local")
        url.searchParams.set("location[directory]", tmp.path)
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

    yield* pluginsLoaded(context, tmp.path)

    const secretA = "sk-test-secret-alpha-998877"
    const secretB = "sk-test-secret-beta-665544"

    const addA = yield* request("POST", "/api/credential", {
      integrationID: "openai",
      label: "Acct Alpha",
      value: { type: "key", key: secretA },
    })
    expect(addA.status).toBe(200)

    const addB = yield* request("POST", "/api/integration/openai/connect/key", {
      key: secretB,
      label: "Acct Beta",
    })
    expect(addB.status).toBe(204)

    const overview = yield* request("GET", "/api/pool")
    expect(overview.status).toBe(200)
    expect(overview.raw).not.toContain(secretA)
    expect(overview.raw).not.toContain(secretB)

    const openaiSummary = overview.body.data.pools.find(
      (item: { integrationID: string }) => item.integrationID === "openai",
    )
    expect(openaiSummary).toBeDefined()
    expect(openaiSummary.totalAccounts).toBe(2)
    expect(openaiSummary.availableAccounts).toBe(2)
    expect(openaiSummary.accounts.map((a: { label: string }) => a.label).sort()).toEqual(["Acct Alpha", "Acct Beta"])

    const accountAlpha = openaiSummary.accounts.find((a: { label: string }) => a.label === "Acct Alpha")
    expect(accountAlpha).toBeDefined()

    const disableAlpha = yield* request("PATCH", "/api/pool/openai/account", {
      accountKey: accountAlpha.accountKey,
      enabled: false,
      priority: 10,
      weight: 3,
      maxConcurrency: 4,
    })
    expect(disableAlpha.status).toBe(200)
    expect(disableAlpha.body.data).toMatchObject({
      accountKey: accountAlpha.accountKey,
      enabled: false,
      status: "disabled",
      priority: 10,
      weight: 3,
      maxConcurrency: 4,
    })

    const getOpenAI = yield* request("GET", "/api/pool/openai")
    expect(getOpenAI.status).toBe(200)
    expect(getOpenAI.body.data.availableAccounts).toBe(1)

    const enableUnlimited = yield* request("PATCH", "/api/pool/openai/account", {
      accountKey: accountAlpha.accountKey,
      enabled: true,
      maxConcurrency: null,
      resetHealth: true,
    })
    expect(enableUnlimited.status).toBe(200)
    expect(enableUnlimited.body.data).toMatchObject({
      accountKey: accountAlpha.accountKey,
      enabled: true,
      status: "ready",
      maxConcurrency: null,
    })

    const missingAcct = yield* request("PATCH", "/api/pool/openai/account", {
      accountKey: "credential:does-not-exist",
      enabled: false,
    })
    expect(missingAcct.status).toBe(404)
    expect(missingAcct.body).toMatchObject({ _tag: "PoolAccountNotFoundError" })

    const missingInteg = yield* request("GET", "/api/pool/nonexistent-provider")
    expect(missingInteg.status).toBe(404)
    expect(missingInteg.body).toMatchObject({ _tag: "IntegrationNotFoundError" })

    const setOpenAIStrategy = yield* request("POST", "/api/pool/strategy", {
      integrationID: "openai",
      strategy: "round_robin",
    })
    expect(setOpenAIStrategy.status).toBe(204)

    const setDefaultStrategy = yield* request("POST", "/api/pool/strategy", {
      strategy: "priority",
    })
    expect(setDefaultStrategy.status).toBe(204)

    const afterStrategy = yield* request("GET", "/api/pool")
    expect(afterStrategy.status).toBe(200)
    expect(afterStrategy.body.data.defaultStrategy).toBe("priority")
    const afterOpenAI = afterStrategy.body.data.pools.find(
      (item: { integrationID: string }) => item.integrationID === "openai",
    )
    expect(afterOpenAI.strategy).toBe("round_robin")

    const resetRes = yield* request("POST", "/api/pool/reset", {
      integrationID: "openai",
      accountKey: accountAlpha.accountKey,
    })
    expect(resetRes.status).toBe(204)
  }),
)
