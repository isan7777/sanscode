import { Argument, Flag, GlobalFlag } from "effect/cli"
import { Schema } from "effect"
import { CliFlag } from "../framework/flag"
import { Spec } from "../framework/spec"
import { parseServerURL } from "../services/service-urls"
import { Updater } from "../services/updater"

export const PrintLogs = GlobalFlag.Setting("print-logs")({
  flag: Flag.Boolean("print-logs").pipe(
    Flag.withDescription("Print logs to stderr (server logs require --standalone)"),
    Flag.withDefault(false),
  ),
})

export const Standalone = GlobalFlag.Setting("standalone")({
  flag: Flag.Boolean("standalone").pipe(
    Flag.withDescription("Run with a private server instead of the background service"),
    Flag.withDefault(false),
  ),
})

export const Server = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withDescription("Connect to a server URL instead of the background service"),
    Flag.optional,
  ),
})

export const Public = GlobalFlag.Setting("public")({
  flag: Flag.Boolean("public").pipe(
    Flag.withDescription("Run in isolated PUBLIC/ANONYMOUS mode without connecting OpenCode accounts or saved credentials"),
    Flag.withDefault(false),
  ),
})

export const Anonymous = GlobalFlag.Setting("anonymous")({
  flag: Flag.Boolean("anonymous").pipe(
    Flag.withDescription("Alias for --public: run in isolated anonymous mode without stored accounts"),
    Flag.withDefault(false),
  ),
})

const ServerFlags = [Standalone, Server] as const

declare const OPENCODE_CLI_NAME: string | undefined

const ServerParams = {
  standalone: Standalone.flag,
  server: Server.flag,
}

const serverURLFlag = (description: string) =>
  Flag.String("url").pipe(
    Flag.withDescription(description),
    Flag.mapTryCatch(
      parseServerURL,
      () => "Expected an HTTP(S) server URL without credentials, query parameters, or a fragment",
    ),
    Flag.optional,
  )

const PermissionParams = {
  auto: Flag.Boolean("auto").pipe(
    Flag.withDescription("Auto-approve permissions that are not explicitly denied"),
    Flag.withDefault(false),
  ),
  yolo: Flag.Boolean("yolo").pipe(Flag.withDefault(false), Flag.withHidden),
  dangerouslySkipPermissions: Flag.Boolean("dangerously-skip-permissions").pipe(
    Flag.withDefault(false),
    Flag.withHidden,
  ),
}

const LoginParams = {
  target: Argument.String("target").pipe(
    Argument.withDescription("Integration ID, name, or well-known provider URL"),
    Argument.optional,
  ),
  method: Flag.String("method").pipe(Flag.withDescription("Authentication method ID"), Flag.optional),
  answer: Flag.String("answer").pipe(
    Flag.withDescription("Provider form answer (key=value; repeat for multiple fields)"),
    Flag.atMost(100),
  ),
  apiKey: Flag.String("api-key").pipe(
    Flag.withDescription("API key for non-interactive key authentication"),
    Flag.optional,
  ),
  key: Flag.String("key").pipe(Flag.withDescription("Alias for --api-key"), Flag.withHidden, Flag.optional),
  label: Flag.String("label").pipe(Flag.withDescription("Label for the saved account"), Flag.optional),
}

const Root = Spec.make(typeof OPENCODE_CLI_NAME === "string" ? OPENCODE_CLI_NAME : "sanscode", {
  description: "SansCode command line interface",
  params: {
    ...ServerParams,
    ...PermissionParams,
    directory: Argument.String("directory").pipe(
      Argument.withDescription("Directory to start SansCode in"),
      Argument.optional,
    ),
    continue: Flag.Boolean("continue").pipe(
      Flag.withAlias("c"),
      Flag.withDescription("Continue the last session"),
      Flag.withDefault(false),
    ),
    session: Flag.String("session").pipe(
      Flag.withAlias("s"),
      Flag.withDescription("Session ID to continue, or to create if it does not exist"),
      Flag.optional,
    ),
    prompt: Flag.String("prompt").pipe(Flag.withDescription("Prompt to use"), Flag.optional),
  },
  commands: [
    Spec.make("upgrade", {
      description: "Upgrade SansCode to the latest or a specific version",
      aliases: ["update"],
      params: {
        target: Argument.String("target").pipe(
          Argument.withDescription("Version to upgrade to (with or without a leading v)"),
          Argument.optional,
        ),
        method: Flag.Literals("method", Updater.methods).pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Installation method to use"),
          Flag.optional,
        ),
      },
    }),
    Spec.make("uninstall", {
      description: "Uninstall SansCode, keeping session data, configuration, and state",
      params: {
        dryRun: Flag.Boolean("dry-run").pipe(
          Flag.withDescription("Show what would be removed without removing"),
          Flag.withDefault(false),
        ),
        force: Flag.Boolean("force").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("Skip confirmation prompts"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("acp", {
      description: "Start an Agent Client Protocol server",
      params: {
        login: Flag.Boolean("login").pipe(
          Flag.withDescription("Run auth login instead of starting the server"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("api", {
      description: "Make a request to the running server",
      globalFlags: ServerFlags,
      params: {
        request: Argument.String("operation | method path").pipe(
          Argument.withDescription("OpenAPI operation ID, or an HTTP method followed by a path"),
          Argument.variadic({ min: 1, max: 2 }),
        ),
        data: Flag.String("data").pipe(Flag.withAlias("d"), Flag.withDescription("Request body"), Flag.optional),
        header: Flag.String("header").pipe(
          Flag.withAlias("H"),
          Flag.withDescription("Request header in name:value form"),
          Flag.atMost(100),
        ),
        param: Flag.KeyValuePair("param").pipe(Flag.withDescription("OpenAPI path or query parameter"), Flag.optional),
      },
    }),
    Spec.make("debug", {
      description: "Debugging and troubleshooting tools",
      commands: [
        Spec.make("agents", { description: "List all agents", globalFlags: ServerFlags }),
        Spec.make("config", { description: "List configuration sources", globalFlags: ServerFlags }),
        Spec.make("heap-dump", {
          description: "Write a heap snapshot of the running server and print its path",
          globalFlags: [Server],
          params: {
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory to write the snapshot into instead of the server's log directory"),
              Flag.optional,
            ),
          },
        }),
        Spec.make("paths", {
          description: "Show global paths (data, config, cache, state)",
          params: {
            name: Argument.Literals("name", [
              "db",
              "home",
              "data",
              "config",
              "cache",
              "state",
              "tmp",
              "bin",
              "log",
              "repos",
            ]).pipe(
              Argument.withDescription(
                "Print only one path: db, home, data, config, cache, state, tmp, bin, log, repos",
              ),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("auth", {
      description: "manage integrations and credentials",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("list", {
          description: "list integrations and credentials",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("status", {
          description: "show active auth mode, public isolation status, and connected accounts",
          params: {
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
          },
        }),
        Spec.make("login", {
          description: "connect an integration",
          params: LoginParams,
        }),
        Spec.make("logout", {
          description: "log out of a saved account",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("export", {
          description: "print stored credentials, including secrets, as JSON",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name (exports every integration when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("import", {
          description: "import credentials exported by auth export",
          params: {
            file: Argument.String("file").pipe(
              Argument.withDescription("JSON file to import (reads stdin when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("switch", {
          description: "switch the active account for an integration",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("login", {
      description: "Connect an integration (alias for auth login)",
      hidden: true,
      globalFlags: ServerFlags,
      params: LoginParams,
    }),
    Spec.make("mcp", {
      description: "Manage MCP (Model Context Protocol) servers",
      commands: [
        Spec.make("list", {
          description: "List configured MCP servers and their status",
          globalFlags: ServerFlags,
        }),
        Spec.make("add", {
          description: "Add an MCP server to your configuration",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")),
            command: Argument.String("command").pipe(
              Argument.withDescription("Command and arguments for a local server, passed after --"),
              Argument.variadic({ min: 0 }),
            ),
            url: Flag.String("url").pipe(Flag.withDescription("URL for a remote MCP server"), Flag.optional),
            header: Flag.KeyValuePair("header").pipe(
              Flag.withDescription("HTTP header for a remote server, as name=value"),
              Flag.optional,
            ),
            env: Flag.KeyValuePair("env").pipe(
              Flag.withDescription("Environment variable for a local server, as name=value"),
              Flag.optional,
            ),
            global: Flag.Boolean("global").pipe(
              Flag.withDescription("Write to the global config instead of the project config"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("auth", {
          description: "Authenticate with an OAuth-capable remote MCP server",
          globalFlags: ServerFlags,
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server"), Argument.optional),
          },
        }),
        Spec.make("logout", {
          description: "Remove stored OAuth credentials for an MCP server",
          globalFlags: ServerFlags,
          params: { name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")) },
        }),
      ],
    }),
    Spec.make("plugin", {
      description: "Manage plugins",
      commands: [
        Spec.make("list", {
          description: "List plugins",
          globalFlags: ServerFlags,
          params: {
            builtin: Flag.Boolean("builtin").pipe(
              Flag.withDescription("Include built-in server plugins"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("add", {
          description: "Install a plugin and add it to the global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("npm registry or Git package specifier")),
          },
        }),
        Spec.make("check", {
          description: "Check package plugins for updates",
          globalFlags: ServerFlags,
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("update", {
          description: "Update package plugins",
          globalFlags: ServerFlags,
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target; omit to update all outdated plugins"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("remove", {
          description: "Remove a plugin from global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("configured package specifier")),
          },
        }),
      ],
    }),
    Spec.make("models", {
      description: "List all available models and detect live model availability",
      globalFlags: ServerFlags,
      params: {
        provider: Flag.String("provider").pipe(Flag.withDescription("Filter models by provider ID"), Flag.optional),
        model: Flag.String("model").pipe(
          Flag.withDescription("Target single provider/model reference"),
          Flag.optional,
        ),
        status: Flag.Boolean("status").pipe(
          Flag.withDescription("Display live availability status, latency, default selection, and diagnostics"),
          Flag.withDefault(false),
        ),
        active: Flag.Boolean("active").pipe(
          Flag.withDescription("Show only active/ready models and omit deprecated/unavailable models"),
          Flag.withDefault(false),
        ),
        probe: Flag.Boolean("probe").pipe(
          Flag.withDescription("Probe connected models with a minimal live request to detect active vs inactive models"),
          Flag.withDefault(false),
        ),
        all: Flag.Boolean("all").pipe(
          Flag.withDescription("Include disconnected catalog models and disabled/deprecated entries"),
          Flag.withDefault(false),
        ),
        setDefault: Flag.String("set-default").pipe(
          Flag.withDescription("Set default CLI/session model (provider/model)"),
          Flag.optional,
        ),
        json: Flag.Boolean("json").pipe(Flag.withDescription("Output model status as JSON"), Flag.withDefault(false)),
      },
    }),
    Spec.make("stats", {
      description: "Show shareable usage statistics",
      globalFlags: ServerFlags,
      params: {
        days: Flag.Int("days").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          Flag.withDescription("Show the last N days; 0 means today"),
          Flag.optional,
        ),
        year: Flag.Int("year").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1970, maximum: 9_999 }))),
          Flag.withDescription("Show a calendar year"),
          Flag.optional,
        ),
        all: Flag.Boolean("all").pipe(Flag.withDescription("Show lifetime statistics"), Flag.withDefault(false)),
        project: Flag.String("project").pipe(
          Flag.withDescription('Filter by project ID, or use "." for the current project'),
          Flag.optional,
        ),
        models: Flag.Boolean("models").pipe(Flag.withDescription("Show model usage"), Flag.withDefault(false)),
        tools: Flag.Boolean("tools").pipe(Flag.withDescription("Show tool reliability"), Flag.withDefault(false)),
        cost: Flag.Boolean("cost").pipe(Flag.withDescription("Show cost and token details"), Flag.withDefault(false)),
        full: Flag.Boolean("full").pipe(Flag.withDescription("Show every detailed section"), Flag.withDefault(false)),
        limit: Flag.Int("limit").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
          Flag.withDescription("Number of rows in detailed sections"),
          Flag.withDefault(5),
        ),
        json: Flag.Boolean("json").pipe(Flag.withDescription("Output statistics as JSON"), Flag.withDefault(false)),
      },
    }),
    Spec.make("mini", {
      description: "Start the minimal interactive interface",
      globalFlags: ServerFlags,
      params: {
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session when continuing"),
          Flag.withDefault(false),
        ),
        replay: Flag.Boolean("replay").pipe(
          Flag.withDescription("Restore session history on resume and resize (disable with --no-replay)"),
          Flag.optional,
        ),
        replayLimit: Flag.Int("replay-limit").pipe(
          Flag.withDescription("Limit replay to the newest N messages (default: 200)"),
          Flag.optional,
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        prompt: Flag.String("prompt").pipe(Flag.withDescription("Prompt to use"), Flag.optional),
        demo: Flag.Boolean("demo").pipe(Flag.withDefault(false), Flag.withHidden),
      },
    }),
    Spec.make("run", {
      description: "Run SansCode with a message",
      globalFlags: ServerFlags,
      params: {
        message: Argument.String("message").pipe(
          Argument.withDescription("Message to send"),
          Argument.variadic({ min: 0 }),
        ),
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session before continuing"),
          Flag.withDefault(false),
        ),
        worktree: CliFlag.optionalValue("worktree", "name").pipe(
          Flag.withAlias("w"),
          Flag.withDescription("Start a new session in a new git worktree, optionally with this name"),
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model#variant"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        format: Flag.Literals("format", ["default", "json"]).pipe(
          Flag.withDescription("Output format"),
          Flag.withDefault("default"),
        ),
        file: Flag.String("file").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("File to attach to the message"),
          Flag.atMost(100),
        ),
        title: Flag.String("title").pipe(Flag.withDescription("Session title"), Flag.optional),
        archived: Flag.Boolean("archived").pipe(
          Flag.withDescription(
            "Create the session archived so it stays out of session lists (useful for scripted or CI runs)",
          ),
          Flag.withDefault(false),
        ),
        thinking: Flag.Boolean("thinking").pipe(Flag.withDescription("Show thinking blocks"), Flag.withDefault(false)),
        ...PermissionParams,
      },
    }),
    Spec.make("session", {
      description: "Manage sessions",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("list", {
          description: "List top-level sessions in the current project, newest first",
          params: {
            maxCount: Flag.Int("max-count").pipe(
              Flag.withAlias("n"),
              Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
              Flag.withDescription("Limit to N most recent sessions (default: 100)"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("delete", {
          description: "Delete a session and its child sessions",
          params: {
            sessionID: Argument.String("sessionID").pipe(Argument.withDescription("Session ID to delete")),
          },
        }),
        Spec.make("export", {
          description: "Export session data as JSON",
          params: {
            session: Argument.String("session").pipe(
              Argument.withDescription("Session ID to export"),
              Argument.optional,
            ),
            sanitize: Flag.Boolean("sanitize").pipe(
              Flag.withDescription("Redact sensitive transcript and file data"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("import", {
          description: "Import session data from a JSON file or URL",
          params: {
            file: Argument.String("file").pipe(Argument.withDescription("JSON file or URL to import")),
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory in which to import the session"),
              Flag.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("service", {
      description: "Manage the background server",
      commands: [
        Spec.make("start", { description: "Start the background server" }),
        Spec.make("restart", { description: "Restart the background server" }),
        Spec.make("status", { description: "Show background server status" }),
        Spec.make("stop", { description: "Stop the background server" }),
        Spec.make("get", {
          description: "Get service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env"), Argument.optional),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("set", {
          description: "Set service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            value: Argument.String("value").pipe(
              Argument.withDescription("Setting value or environment variable name"),
            ),
            nestedValue: Argument.String("env-value").pipe(
              Argument.withDescription("Environment variable value"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("unset", {
          description: "Unset service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("reload", {
      description: "Reload configuration",
      globalFlags: ServerFlags,
    }),
    Spec.make("machine", {
      description: "Manage remote machines",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("add", {
          description: "Add a machine and print a one-time join string",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine")),
            url: serverURLFlag("Use an external HTTP(S) server URL in the join string"),
            replace: Flag.Boolean("replace").pipe(
              Flag.withDescription("Replace the key of an already-paired machine"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("list", {
          description: "List machines",
        }),
        Spec.make("remove", {
          description: "Remove a machine",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine")),
          },
        }),
      ],
    }),
    Spec.make("pair", {
      description: "Print one-time links to connect a browser or app",
      params: {
        url: serverURLFlag("Use an external HTTP(S) server URL in pairing links"),
        remote: Flag.Boolean("remote").pipe(
          Flag.withDescription(
            "Pair through the OpenTunnel remote address, enabling remote access if needed (exposes the server to the internet)",
          ),
          Flag.withDefault(false),
        ),
        yes: Flag.Boolean("yes").pipe(
          Flag.withAlias("y"),
          Flag.withDescription(
            "Accept exposing the server to the internet when --remote enables remote access for the first time (required without an interactive terminal)",
          ),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("serve", {
      description: "Start the v2 API and web server",
      params: {
        hostname: Flag.String("hostname").pipe(Flag.optional),
        port: Flag.Int("port").pipe(Flag.optional),
        cors: Flag.String("cors").pipe(
          Flag.withSchema(Schema.NonEmptyString),
          Flag.withDescription("Additional allowed CORS origin (repeat for multiple origins)"),
          Flag.atLeast(0),
        ),
        service: Flag.Boolean("service").pipe(Flag.withDefault(false)),
        stdio: Flag.Boolean("stdio").pipe(Flag.withDefault(false)),
      },
    }),
    Spec.make("integration", {
      description: "Manage multi-account integrations and concurrency pools",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("connect", {
          description: "Connect an account to an integration (OAuth, API key, or form)",
          params: LoginParams,
        }),
        Spec.make("list", {
          description: "List connected accounts across integrations",
          params: {
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
            all: Flag.Boolean("all").pipe(
              Flag.withDescription("Include integrations with no connected accounts"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("pool", {
          description: "Show integration account pool capacity and concurrency status",
          params: {
            target: Argument.String("integration").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
            watch: Flag.Boolean("watch").pipe(Flag.withDescription("Refresh live every second"), Flag.withDefault(false)),
          },
        }),
        Spec.make("status", {
          description: "Monitor detailed status for all integration accounts",
          params: {
            target: Argument.String("integration").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
            watch: Flag.Boolean("watch").pipe(Flag.withDescription("Refresh live every second"), Flag.withDefault(false)),
          },
        }),
        Spec.make("remove", {
          description: "Remove a connected account from an integration",
          params: {
            target: Argument.String("integration").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            account: Argument.String("account").pipe(
              Argument.withDescription("Account key, credential ID, or label (opens picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("enable", {
          description: "Enable an account in the integration pool",
          params: {
            target: Argument.String("integration").pipe(Argument.withDescription("Integration ID or name")),
            account: Argument.String("account").pipe(
              Argument.withDescription("Account key, credential ID, or label"),
            ),
          },
        }),
        Spec.make("disable", {
          description: "Disable an account in the integration pool",
          params: {
            target: Argument.String("integration").pipe(Argument.withDescription("Integration ID or name")),
            account: Argument.String("account").pipe(
              Argument.withDescription("Account key, credential ID, or label"),
            ),
          },
        }),
        Spec.make("config", {
          description: "Configure priority, weight, concurrency limits, or state for an account",
          params: {
            target: Argument.String("integration").pipe(Argument.withDescription("Integration ID or name")),
            account: Argument.String("account").pipe(
              Argument.withDescription("Account key, credential ID, or label"),
            ),
            priority: Flag.Int("priority").pipe(
              Flag.withDescription("Scheduling priority (higher values are preferred)"),
              Flag.optional,
            ),
            weight: Flag.Int("weight").pipe(
              Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
              Flag.withDescription("Load balancing weight (>= 1)"),
              Flag.optional,
            ),
            maxConcurrency: Flag.Int("max-concurrency").pipe(
              Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
              Flag.withDescription("Maximum concurrent requests allowed on this account (>= 1)"),
              Flag.optional,
            ),
            unlimited: Flag.Boolean("unlimited").pipe(
              Flag.withDescription("Remove concurrency limit on this account"),
              Flag.withDefault(false),
            ),
            enable: Flag.Boolean("enable").pipe(
              Flag.withDescription("Enable this account in the pool"),
              Flag.withDefault(false),
            ),
            disable: Flag.Boolean("disable").pipe(
              Flag.withDescription("Disable this account in the pool"),
              Flag.withDefault(false),
            ),
            resetHealth: Flag.Boolean("reset-health").pipe(
              Flag.withDescription("Clear cooldown and consecutive error counters for this account"),
              Flag.withDefault(false),
            ),
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
          },
        }),
      ],
    }),
    Spec.make("provider", {
      description: "Inspect available AI providers and endpoint auth modes",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("list", {
          description: "List providers available in the current runtime mode",
          params: {
            all: Flag.Boolean("all").pipe(
              Flag.withDescription("Include configured public providers and unconnected integrations"),
              Flag.withDefault(false),
            ),
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
          },
        }),
      ],
    }),
    Spec.make("config", {
      description: "Inspect configuration and manage independent public/anonymous provider settings",
      globalFlags: ServerFlags,
      params: {
        json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
      },
      commands: [
        Spec.make("show", {
          description: "Show redacted active configuration and independent public config",
          params: {
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
          },
        }),
        Spec.make("path", {
          description: "Show configuration paths (global, public.json, public-keys.json)",
        }),
        Spec.make("provider", {
          description: "Configure independent public/anonymous backends and local API keys",
          commands: [
            Spec.make("list", {
              description: "List configured independent public providers",
              params: {
                json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
              },
            }),
            Spec.make("set", {
              description: "Add or update an independent public/anonymous provider backend",
              params: {
                id: Argument.String("id").pipe(Argument.withDescription("Provider ID (e.g. ollama-public, openrouter-anon)")),
                url: Flag.String("url").pipe(Flag.withDescription("Provider base URL (http:// or https://)")),
                name: Flag.String("name").pipe(Flag.withDescription("Display name"), Flag.optional),
                pkg: Flag.String("package").pipe(
                  Flag.withDescription("Provider package (default: @opencode/ai/providers/openai-compatible)"),
                  Flag.optional,
                ),
                model: Flag.String("model").pipe(
                  Flag.withDescription("Model ID to register (repeat for multiple models)"),
                  Flag.atLeast(0),
                ),
                header: Flag.String("header").pipe(
                  Flag.withDescription("Custom header in name:value format (repeat for multiple)"),
                  Flag.atLeast(0),
                ),
                apiKey: Flag.String("api-key").pipe(
                  Flag.withDescription("Optional local API key stored securely in 0600 public-keys.json"),
                  Flag.optional,
                ),
                enable: Flag.Boolean("enable").pipe(
                  Flag.withDescription("Enable this provider in public mode"),
                  Flag.withDefault(false),
                ),
                disable: Flag.Boolean("disable").pipe(
                  Flag.withDescription("Disable this provider in public mode"),
                  Flag.withDefault(false),
                ),
                defaultModel: Flag.Boolean("default").pipe(
                  Flag.withDescription("Set the first --model as public defaultModel"),
                  Flag.withDefault(false),
                ),
                json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
              },
            }),
            Spec.make("remove", {
              description: "Remove an independent public provider configuration",
              params: {
                id: Argument.String("id").pipe(Argument.withDescription("Provider ID to remove")),
                keepKey: Flag.Boolean("keep-key").pipe(
                  Flag.withDescription("Keep any stored key in public-keys.json"),
                  Flag.withDefault(false),
                ),
                json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
              },
            }),
            Spec.make("key", {
              description: "Set or remove a local API key for a public provider in 0600 public-keys.json",
              params: {
                id: Argument.String("id").pipe(Argument.withDescription("Provider ID")),
                apiKey: Argument.String("api-key").pipe(
                  Argument.withDescription("API key (prompts hidden input when omitted)"),
                  Argument.optional,
                ),
                remove: Flag.Boolean("remove").pipe(
                  Flag.withDescription("Remove the stored local key for this provider"),
                  Flag.withDefault(false),
                ),
                json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
              },
            }),
          ],
        }),
        Spec.make("privacy", {
          description: "Configure public/anonymous request metadata stripping and default model",
          params: {
            stripMetadata: Flag.Boolean("strip-metadata").pipe(
              Flag.withDescription("Strip session/project/org lineage headers in public mode"),
              Flag.optional,
            ),
            stripAttribution: Flag.Boolean("strip-attribution").pipe(
              Flag.withDescription("Strip HTTP-Referer/X-Title/client attribution headers in public mode"),
              Flag.optional,
            ),
            defaultModel: Flag.String("default-model").pipe(
              Flag.withDescription("Default provider/model used in public mode"),
              Flag.optional,
            ),
            clearDefaultModel: Flag.Boolean("clear-default-model").pipe(
              Flag.withDescription("Clear the public mode defaultModel"),
              Flag.withDefault(false),
            ),
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
          },
        }),
      ],
    }),
    Spec.make("pool", {
      description: "Monitor and manage the integration concurrency pool",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("status", {
          description: "Monitor pool activity, active leases, and account capacity",
          params: {
            target: Argument.String("integration").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            json: Flag.Boolean("json").pipe(Flag.withDescription("Output JSON"), Flag.withDefault(false)),
            watch: Flag.Boolean("watch").pipe(Flag.withDescription("Refresh live every second"), Flag.withDefault(false)),
          },
        }),
        Spec.make("strategy", {
          description: "Set the account selection strategy (least_loaded, round_robin, priority)",
          params: {
            first: Argument.String("strategy | integration").pipe(
              Argument.withDescription("Selection strategy, or integration ID when setting per-integration strategy"),
            ),
            second: Argument.String("strategy").pipe(
              Argument.withDescription("Selection strategy when first argument is an integration"),
              Argument.optional,
            ),
            integration: Flag.String("integration").pipe(
              Flag.withDescription("Apply strategy only to this integration"),
              Flag.optional,
            ),
          },
        }),
        Spec.make("reset", {
          description: "Reset cooldowns, error counters, and health state in the pool",
          params: {
            target: Argument.String("integration").pipe(
              Argument.withDescription("Integration ID or name (resets all pools when omitted)"),
              Argument.optional,
            ),
            account: Flag.String("account").pipe(
              Flag.withDescription("Reset only this account key, credential ID, or label"),
              Flag.optional,
            ),
          },
        }),
      ],
    }),
  ],
})

export const Commands = Root
