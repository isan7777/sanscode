import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Integration } from "@opencode/schema/integration"
import { Timestamps } from "../database/schema.sql.js"

export const IntegrationPoolAccountTable = sqliteTable(
  "integration_pool_account",
  {
    account_key: text().primaryKey(),
    integration_id: text().$type<Integration.ID>().notNull(),
    enabled: integer({ mode: "boolean" }).notNull().default(true),
    priority: integer().notNull().default(0),
    weight: integer().notNull().default(1),
    max_concurrency: integer(),
    cooldown_until: integer(),
    status_override: text(),
    last_error_code: text(),
    last_error_message: text(),
    consecutive_failures: integer().notNull().default(0),
    total_requests: integer().notNull().default(0),
    successful_requests: integer().notNull().default(0),
    failed_requests: integer().notNull().default(0),
    rate_limit_hits: integer().notNull().default(0),
    total_input_tokens: integer().notNull().default(0),
    total_output_tokens: integer().notNull().default(0),
    last_used_at: integer(),
    rate_limit_remaining_requests: integer(),
    rate_limit_remaining_tokens: integer(),
    rate_limit_reset_at: integer(),
    ...Timestamps,
  },
  (table) => [index("integration_pool_account_integration_idx").on(table.integration_id)],
)
