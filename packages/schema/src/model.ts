export * as Model from "./model.js"

import { Schema, Struct } from "effect"
import { optional, statics } from "./schema.js"
import { Provider } from "./provider.js"
import { Compatibility, MaxTokensField, MediaInput, ReasoningField } from "./model-compatibility.js"
import { Money } from "./money.js"
import { FreeformFormat } from "./tool.js"
import { ephemeral, inventory } from "./event.js"

export const ID = Schema.String.pipe(Schema.brand("Model.ID"), Schema.annotate({ identifier: "Model.ID" }))
export type ID = typeof ID.Type

const Updated = ephemeral({ type: "model.updated", schema: {} })
const HealthUpdated = ephemeral({
  type: "model.health.updated",
  schema: {
    providerID: Provider.ID,
    modelID: ID,
    status: Schema.String,
  },
})
export const Event = { Updated, HealthUpdated, Definitions: inventory(Updated, HealthUpdated) }

export const VariantID = Schema.String.pipe(Schema.brand("Model.VariantID"))
export type VariantID = typeof VariantID.Type

export const Ref = Schema.Struct({
  id: ID,
  providerID: Provider.ID,
  variant: VariantID.pipe(optional),
})
  .annotate({ identifier: "Model.Ref" })
  .pipe(
    statics((schema) => ({
      parse: (input: string) => {
        const providerEnd = input.indexOf("/")
        if (providerEnd <= 0) throw new Error(`Invalid model reference: ${input}`)
        const providerID = input.slice(0, providerEnd)
        const variantStart = input.indexOf("#", providerEnd + 1)
        const id = input.slice(providerEnd + 1, variantStart === -1 ? undefined : variantStart)
        const variant = variantStart === -1 ? undefined : input.slice(variantStart + 1)
        if (!id || providerID.includes("#") || (variant !== undefined && (!variant || variant.includes("#"))))
          throw new Error(`Invalid model reference: ${input}`)
        return schema.make({
          providerID: Provider.ID.make(providerID),
          id: ID.make(id),
          ...(variant ? { variant: VariantID.make(variant) } : {}),
        })
      },
    })),
  )
export interface Ref extends Schema.Schema.Type<typeof Ref> {}

export { Compatibility, MaxTokensField, MediaInput, ReasoningField }

export const Family = Schema.String.pipe(Schema.brand("Model.Family"))
export type Family = typeof Family.Type

/**
 * What a model produces, from models.dev. Open-ended: new types keep being added. Only chat models are offered for
 * sessions; an unset type means chat. Realtime models that answer in speech are offered as voice models.
 */
export type Type = "chat" | "decision" | "image" | "video" | "realtime" | "embedding" | "transcription" | (string & {})
export const Type: Schema.Codec<Type> = Schema.Union([
  Schema.Literals(["chat", "decision", "image", "video", "realtime", "embedding", "transcription"]),
  Schema.String,
]).annotate({ identifier: "Model.Type" })

export const Settings = Schema.StructWithRest(
  Schema.Struct(Struct.pick(Provider.Settings.schema.fields, ["compaction", "cache", "encoding"])),
  // Provider packages may define arbitrary model-level options beyond OpenCode's shared compaction policy.
  [Schema.Record(Schema.String, Schema.Any)],
).annotate({ identifier: "Model.Settings" })
export type Settings = typeof Settings.Type

// Variants switch request settings. The prompt cache belongs to the model, so a variant can't change it.
const VariantSettings = Schema.StructWithRest(
  Schema.Struct(Struct.omit(Settings.schema.fields, ["cache"])),
  Settings.records,
).annotate({ identifier: "Model.VariantSettings" })

export const Overlays = {
  settings: Settings.pipe(optional),
  headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
  body: Schema.Record(Schema.String, Schema.Any).pipe(optional),
}

export interface Capabilities extends Schema.Schema.Type<typeof Capabilities> {}
export const Capabilities = Schema.Struct({
  tools: Schema.Boolean,
  /** Freeform tool input formats advertised by the selected API. Absent or empty means JSON tools only. */
  freeform: Schema.Array(FreeformFormat).pipe(optional),
  input: Schema.Array(Schema.String),
  output: Schema.Array(Schema.String),
  /** Whether the model accepts a sampling temperature. Unknown when unset. */
  temperature: Schema.Boolean.pipe(optional),
})
  .annotate({ identifier: "Model.Capabilities" })
  .pipe(
    statics(() => ({
      default: () => ({ tools: true, input: ["text", "image"], output: ["text"] }) satisfies Capabilities,
    })),
  )

export interface Cost extends Schema.Schema.Type<typeof Cost> {}
export const Cost = Schema.Struct({
  tier: Schema.Struct({
    type: Schema.tag("context"),
    size: Schema.Int,
  }).pipe(optional),
  input: Money.USDPerMillionTokens,
  output: Money.USDPerMillionTokens,
  cache: Schema.Struct({
    read: Money.USDPerMillionTokens,
    write: Money.USDPerMillionTokens,
  }),
}).annotate({ identifier: "Model.Cost" })

export interface Variant extends Schema.Schema.Type<typeof Variant> {}
export const Variant = Schema.Struct({
  id: VariantID,
  ...Overlays,
  settings: VariantSettings.pipe(optional),
}).annotate({ identifier: "Model.Variant" })

/**
 * Set on a model that is another model served faster or slower, such as "gpt-5.5-fast" for "gpt-5.5". Clients offer
 * it as a speed of that model instead of listing it.
 */
export interface Speed extends Schema.Schema.Type<typeof Speed> {}
export const Speed = Schema.Struct({
  /** The same provider's model at its standard speed. */
  base: ID,
  /** The speed's name, such as "fast" or "flex". */
  id: Schema.String,
  /** Whether it is faster than the standard speed. A slower speed trades latency for a lower price. */
  faster: Schema.Boolean,
}).annotate({ identifier: "Model.Speed" })

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  id: ID,
  modelID: ID,
  providerID: Provider.ID,
  canonical: Provider.ID.pipe(optional),
  type: Type.pipe(optional),
  family: Family.pipe(optional),
  name: Schema.String,
  compatibility: Compatibility.pipe(optional),
  package: Provider.Package.pipe(optional),
  ...Overlays,
  capabilities: Capabilities,
  variants: Schema.Array(Variant),
  /** Experimental: may change without compatibility guarantees. */
  experimental: Schema.Struct({ speed: Speed.pipe(optional) }).pipe(optional),
  time: Schema.Struct({
    released: Schema.Finite,
  }),
  cost: Schema.Array(Cost),
  status: Schema.Literals(["alpha", "beta", "deprecated", "active"]),
  enabled: Schema.Boolean,
  limit: Schema.Struct({
    context: Schema.Int,
    input: Schema.Int.pipe(optional),
    output: Schema.Int,
  }),
})
  .annotate({ identifier: "Model.Info" })
  .pipe(
    statics(() => ({
      default: (providerID: Provider.ID, id: ID) =>
        ({
          id,
          modelID: id,
          providerID,
          name: id,
          capabilities: Capabilities.default(),
          variants: [],
          time: { released: 0 },
          cost: [],
          status: "active",
          enabled: true,
          limit: { context: 200_000, output: 32_000 },
        }) satisfies Info,
    })),
  )

export const AvailabilityStatus = Schema.Literals([
  "active",
  "ready",
  "cooldown",
  "deprecated",
  "unavailable",
  "auth_error",
  "disconnected",
  "disabled",
]).annotate({ identifier: "Model.AvailabilityStatus" })
export type AvailabilityStatus = typeof AvailabilityStatus.Type

export const RuntimeHealthSource = Schema.Literals(["probe", "runtime"]).annotate({
  identifier: "Model.RuntimeHealthSource",
})
export type RuntimeHealthSource = typeof RuntimeHealthSource.Type

export interface StatusInfo extends Schema.Schema.Type<typeof StatusInfo> {}
export const StatusInfo = Schema.Struct({
  id: ID,
  modelID: ID,
  providerID: Provider.ID,
  providerName: Schema.String,
  integrationID: Schema.String,
  name: Schema.String,
  type: Type.pipe(optional),
  family: Family.pipe(optional),
  catalogStatus: Schema.Literals(["alpha", "beta", "deprecated", "active"]),
  enabled: Schema.Boolean,
  connected: Schema.Boolean,
  isDefault: Schema.Boolean,
  isSmallDefault: Schema.Boolean,
  status: AvailabilityStatus,
  verified: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  readyAccounts: Schema.Int,
  totalAccounts: Schema.Int,
  cooldownUntil: Schema.NullOr(Schema.Finite),
  cooldownRemainingMs: Schema.Finite,
  lastCheckedAt: Schema.NullOr(Schema.Finite),
  lastLatencyMs: Schema.NullOr(Schema.Finite),
  lastError: Schema.NullOr(Schema.String),
  lastAccountMask: Schema.NullOr(Schema.String),
  lastSource: Schema.NullOr(RuntimeHealthSource),
  contextLimit: Schema.Int,
  outputLimit: Schema.Int,
  free: Schema.Boolean,
}).annotate({ identifier: "Model.StatusInfo" })

export interface StatusSummary extends Schema.Schema.Type<typeof StatusSummary> {}
export const StatusSummary = Schema.Struct({
  defaultModel: Schema.NullOr(Schema.String),
  smallModel: Schema.NullOr(Schema.String),
  counts: Schema.Struct({
    total: Schema.Int,
    active: Schema.Int,
    ready: Schema.Int,
    cooldown: Schema.Int,
    deprecated: Schema.Int,
    unavailable: Schema.Int,
    authError: Schema.Int,
    disconnected: Schema.Int,
    disabled: Schema.Int,
    verified: Schema.Int,
  }),
  models: Schema.Array(StatusInfo),
  updatedAt: Schema.Finite,
}).annotate({ identifier: "Model.StatusSummary" })

export interface ProbePayload extends Schema.Schema.Type<typeof ProbePayload> {}
export const ProbePayload = Schema.Struct({
  providerID: Schema.optional(Provider.ID),
  modelID: Schema.optional(ID),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  includeUnverifiedOnly: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "Model.ProbePayload" })

export interface ProbeItemResult extends Schema.Schema.Type<typeof ProbeItemResult> {}
export const ProbeItemResult = Schema.Struct({
  providerID: Provider.ID,
  modelID: ID,
  status: AvailabilityStatus,
  latencyMs: Schema.Finite,
  accountMask: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  checkedAt: Schema.Finite,
}).annotate({ identifier: "Model.ProbeItemResult" })

export interface ProbeResponse extends Schema.Schema.Type<typeof ProbeResponse> {}
export const ProbeResponse = Schema.Struct({
  probed: Schema.Int,
  active: Schema.Int,
  inactive: Schema.Int,
  results: Schema.Array(ProbeItemResult),
  summary: StatusSummary,
}).annotate({ identifier: "Model.ProbeResponse" })
