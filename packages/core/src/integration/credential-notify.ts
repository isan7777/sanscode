export * as CredentialNotify from "./credential-notify.js"

import { Effect } from "effect"
import type { Credential } from "@opencode/schema/credential"
import type { Integration } from "@opencode/schema/integration"

export interface CredentialChange {
  readonly kind: "updated" | "removed"
  readonly integrationID: Integration.ID
  readonly credentialID: Credential.ID
}

const listeners = new Set<(change: CredentialChange) => Effect.Effect<void>>()

export function subscribe(listener: (change: CredentialChange) => Effect.Effect<void>) {
  listeners.add(listener)
  return Effect.sync(() => {
    listeners.delete(listener)
  })
}

export const notify = Effect.fnUntraced(function* (change: CredentialChange) {
  for (const listener of [...listeners]) {
    yield* listener(change)
  }
})
