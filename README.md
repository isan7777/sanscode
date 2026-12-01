# SansCode

AI coding agent CLI and TUI built on the OpenCode runtime, extended with a concurrent **Multi-Account Integration Pool**, automatic load balancing, account isolation, and instant failover.

---

## Core Capabilities

- **Full OpenCode Core Compatibility**: Retains OpenCode's session engine, built-in agents (`build`, `plan`, `general`), ACP mode, MCP servers, TUI (`mini`), headless API server (`serve`), providers, and plugin ecosystem.
- **Isolated Runtime State**: Uses dedicated SansCode directories (`~/.config/sanscode`, `~/.local/share/sanscode`, `~/.local/state/sanscode`), database (`sanscode.db` / `sanscode-local.db`), and background service ports (`0xc1de` / `0xc1df`), leaving any existing OpenCode data untouched while still recognizing `opencode.json` and `OPENCODE_*` compatibility overrides where needed.
- **Unlimited Multi-Account Pool**: Connect as many accounts as needed for any integration via OAuth, API key, external credentials, CLI login commands, or environment variables—without arbitrary per-provider account limits.
- **True Concurrent Execution & Load Balancing**: Runs parallel requests simultaneously across all healthy accounts for the same provider using:
  - `least_loaded` (default): prefers healthy accounts with the lowest concurrent utilization (`inFlight / weight`), highest remaining rate-limit headroom, and highest configured priority.
  - `round_robin`: cycles evenly across ready accounts.
  - `priority`: prefers highest-priority accounts while failing over seamlessly or overflowing when capped.
- **Per-Account Capacity Controls**: Tune `priority`, `weight`, and optional `maxConcurrency` (queueing cleanly in memory until slots free when every ready account is at capacity) or keep concurrency unbounded.
- **Immediate Automatic Failover**: Retries pre-output account errors (`429` rate limit, `401`/`403` authentication failure, `402` quota exceeded, `5xx` server errors, and transport timeouts) immediately (`0ms`) on another healthy account, while leaving non-account request errors (`InvalidRequest`, `ContentPolicy`, `ContextOverflow`, interrupts) unpenalized.
- **Strict Account Isolation & Secret Redaction**: Binds each request fiber to its own leased account (`CurrentLease`) and redacts tokens, bearer headers, and API keys from logs, errors, and CLI outputs.

---

## Global Installation (Build From Source)

```powershell
bun install
bun run --cwd packages/cli build -- --single
```

Copy the compiled `sanscode` executable into a folder on your `PATH` (for example `%USERPROFILE%\.sanscode\bin`), then run `sanscode` from any directory.

---

## Multi-Account CLI Reference

### Connecting and Listing Accounts

```bash
sanscode integration connect [provider] [--api-key <key>] [--label <name>] [--method <id>] [--answer <k=v>]
sanscode integration list [--json] [--all]
sanscode integration remove [provider] [account]
```

Existing `sanscode auth` subcommands (`list`, `login`, `logout`, `switch`, `export`, `import`) remain available and share the underlying credential store.

### Inspecting Pool Status and Activity

```bash
sanscode integration pool [provider] [--json] [--watch]
sanscode integration status [provider] [--json] [--watch]
sanscode pool status [provider] [--json] [--watch]
```

### Enabling, Disabling, and Configuring Accounts

```bash
sanscode integration enable <provider> <account>
sanscode integration disable <provider> <account>
sanscode integration config <provider> <account> \
  [--priority <n>] [--weight <n>] [--max-concurrency <n>] [--unlimited] \
  [--enable | --disable] [--reset-health] [--json]
```

`<account>` accepts an account key (e.g. `credential:...`, `env:...`), raw credential/env ID, or unique case-insensitive label.

### Pool Scheduling Strategy and Health Reset

```bash
sanscode pool strategy <least_loaded|round_robin|priority>
sanscode pool strategy <provider> <least_loaded|round_robin|priority>
sanscode pool reset [provider] [--account <account>]
```

---

## Development & Verification

```bash
bun run --cwd packages/schema test
bun run --cwd packages/protocol test
bun run --cwd packages/core test -- test/integration-pool.test.ts
bun run --cwd packages/server test -- test/pool.test.ts
bun run --cwd packages/cli test -- test/pool-cli.test.ts
```

For contributor details, see [CONTRIBUTING.md](./CONTRIBUTING.md).
