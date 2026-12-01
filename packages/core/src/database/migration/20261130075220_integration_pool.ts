import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261130075220_integration_pool",
  statements: [
    `
        CREATE TABLE \`integration_pool_account\` (
          \`account_key\` text PRIMARY KEY,
          \`integration_id\` text NOT NULL,
          \`enabled\` integer DEFAULT true NOT NULL,
          \`priority\` integer DEFAULT 0 NOT NULL,
          \`weight\` integer DEFAULT 1 NOT NULL,
          \`max_concurrency\` integer,
          \`cooldown_until\` integer,
          \`status_override\` text,
          \`last_error_code\` text,
          \`last_error_message\` text,
          \`consecutive_failures\` integer DEFAULT 0 NOT NULL,
          \`total_requests\` integer DEFAULT 0 NOT NULL,
          \`successful_requests\` integer DEFAULT 0 NOT NULL,
          \`failed_requests\` integer DEFAULT 0 NOT NULL,
          \`rate_limit_hits\` integer DEFAULT 0 NOT NULL,
          \`total_input_tokens\` integer DEFAULT 0 NOT NULL,
          \`total_output_tokens\` integer DEFAULT 0 NOT NULL,
          \`last_used_at\` integer,
          \`rate_limit_remaining_requests\` integer,
          \`rate_limit_remaining_tokens\` integer,
          \`rate_limit_reset_at\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `,
    `CREATE INDEX \`integration_pool_account_integration_idx\` ON \`integration_pool_account\` (\`integration_id\`);`,
  ],
}

export default migration
