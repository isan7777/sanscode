import { Context } from "effect"
import type { Integration } from "@opencode/schema/integration"

export interface LeasedConnection {
  readonly leaseID: string
  readonly integrationID: Integration.ID
  readonly accountKey: string
  readonly modelID?: string
}

export const CurrentLease = Context.Reference<LeasedConnection | undefined>(
  "@opencode/IntegrationPool/CurrentLease",
  { defaultValue: () => undefined },
)
