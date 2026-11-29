import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Plugin identities stay open so locally authored extensions need no core release. */
export const PluginId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
);
export type PluginId = typeof PluginId.Type;

/** Entry files are relative to the plugin directory, never URLs or parent paths. */
export const PluginEntryPath = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\\u0000?#:]+$/),
);

const PluginMetadataUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:"
        ? true
        : "Plugin metadata URLs must use HTTP(S).";
    } catch {
      return "Plugin metadata URLs must be well-formed HTTP(S) URLs.";
    }
  }),
);

export const PluginManifest = Schema.Struct({
  id: PluginId,
  apiVersion: Schema.Literal(1),
  name: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  /** What stops and what keeps working while the plugin is disabled. */
  whenDisabled: Schema.optionalKey(Schema.String),
  iconUrl: Schema.optionalKey(PluginMetadataUrl),
  sourceUrl: Schema.optionalKey(PluginMetadataUrl),
  entries: Schema.optionalKey(
    Schema.Struct({
      web: Schema.optionalKey(PluginEntryPath),
      server: Schema.optionalKey(PluginEntryPath),
      mobile: Schema.optionalKey(PluginEntryPath),
      desktop: Schema.optionalKey(PluginEntryPath),
    }),
  ),
  /** Host-granted capabilities; a declaration alone does not isolate code. */
  permissions: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type PluginManifest = typeof PluginManifest.Type;

/** Client-wide services require an explicit permission beyond environment-scoped services. */
export const CLIENT_HOST_SERVICES_PERMISSION = "client:host-services";

export const PluginStatus = Schema.Struct({
  manifest: PluginManifest,
  source: Schema.Literals(["builtin", "local", "registry"]),
  enabled: Schema.Boolean,
  status: Schema.Literals(["active", "disabled", "error"]),
  revision: NonNegativeInt,
  error: Schema.optionalKey(Schema.String),
  /** Captured immutable plugin tree; device approvals bind to these bytes. */
  contentSha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  /** Local authoring directory eligible for explicit hot-reload approval. */
  localDevelopmentDirectory: Schema.optionalKey(TrimmedNonEmptyString),
  /** Resolved by the environment host, relative to its authenticated origin. */
  clientModuleUrl: Schema.optionalKey(Schema.String),
  /** Immutable declarative native entry, fetched from the owning environment. */
  mobileModuleUrl: Schema.optionalKey(Schema.String),
});
export type PluginStatus = typeof PluginStatus.Type;

export const PluginSnapshot = Schema.Struct({
  revision: NonNegativeInt,
  plugins: Schema.Array(PluginStatus),
});
export type PluginSnapshot = typeof PluginSnapshot.Type;

export const PluginListInput = Schema.Struct({ query: Schema.optionalKey(Schema.String) });
export type PluginListInput = typeof PluginListInput.Type;
export const PluginSearchInput = PluginListInput;
export type PluginSearchInput = PluginListInput;

export const PluginSetEnabledInput = Schema.Struct({ id: PluginId, enabled: Schema.Boolean });
export type PluginSetEnabledInput = typeof PluginSetEnabledInput.Type;
export const PluginReloadInput = Schema.Struct({ id: Schema.optionalKey(PluginId) });
export type PluginReloadInput = typeof PluginReloadInput.Type;

/** Extension-owned methods validate their own input and output inside this envelope. */
export const PluginInvokeInput = Schema.Struct({
  id: PluginId,
  method: TrimmedNonEmptyString,
  input: Schema.optionalKey(Schema.Unknown),
});
export type PluginInvokeInput = typeof PluginInvokeInput.Type;
export const PluginInvokeResult = Schema.Struct({ output: Schema.Unknown });
export type PluginInvokeResult = typeof PluginInvokeResult.Type;

export const PluginAuthoringTopic = Schema.Literals([
  "overview",
  "thread-panel",
  "composer-banner",
  "working-timer",
  "feature",
  "service",
  "provider",
  "catalog",
]);
export const PluginAuthoringGuideInput = Schema.Struct({
  topic: Schema.optionalKey(PluginAuthoringTopic),
  id: Schema.optionalKey(PluginId),
  /** Words to find in the catalog topic: component slots, props, app modules and their exports. */
  query: Schema.optionalKey(Schema.String),
});
export type PluginAuthoringGuideInput = typeof PluginAuthoringGuideInput.Type;

export const PluginAuthoringGuide = Schema.Struct({
  apiVersion: Schema.Literal(1),
  pluginDirectory: Schema.String,
  workflow: Schema.Array(Schema.String),
  rules: Schema.Array(Schema.String),
  components: Schema.Array(Schema.Struct({ api: Schema.String, purpose: Schema.String })),
  recipes: Schema.Array(
    Schema.Struct({
      topic: PluginAuthoringTopic,
      purpose: Schema.String,
      permissions: Schema.Array(Schema.String),
      notes: Schema.Array(Schema.String),
      files: Schema.Array(Schema.Struct({ path: PluginEntryPath, content: Schema.String })),
    }),
  ),
  services: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      pluginId: Schema.String,
      members: Schema.Array(Schema.String),
      bindings: NonNegativeInt,
      enabled: Schema.Boolean,
      lifecycle: Schema.Boolean,
      scopes: Schema.Array(Schema.String),
    }),
  ),
  catalog: Schema.optionalKey(
    Schema.Struct({
      components: Schema.Array(
        Schema.Struct({
          slot: Schema.String,
          module: Schema.String,
          props: Schema.String,
          usage: Schema.optionalKey(Schema.String),
        }),
      ),
      modules: Schema.Array(
        Schema.Struct({ id: Schema.String, export: Schema.String, signature: Schema.String }),
      ),
      /** Server plugins: live services with members, orchestration events and commands, and thread records. */
      server: Schema.Array(
        Schema.Struct({
          kind: Schema.Literals(["service", "event", "command", "record"]),
          name: Schema.String,
          shape: Schema.String,
        }),
      ),
    }),
  ),
});
export type PluginAuthoringGuide = typeof PluginAuthoringGuide.Type;

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  message: Schema.String,
  id: Schema.optionalKey(PluginId),
}) {}

/** The host refuses to disable these; plugin management and recovery depend on them. */
export const REQUIRED_BUILTIN_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "t3.persistence",
  "t3.auth",
  "t3.http",
  "t3.server",
  "t3.client",
  "t3.desktop",
  "t3.mobile",
]);

/** Provider plugins share one wording; `name` is the provider's display name. */
export const builtinProviderPluginText = (name: string) => ({
  description: `Adds ${name} as an agent provider that threads can run on.`,
  whenDisabled: `${name} becomes unavailable and its threads cannot run new turns. Its settings, its threads and other providers are kept.`,
});

/** Clients translate this from `@t3tools/client-runtime/builtin-plugin-copy`; keep the English in sync. */
const BUILTIN_PLUGIN_TEXT: Record<string, readonly [description: string, whenDisabled: string]> = {
  "t3.chat": [
    "The conversation view where you read a thread, write prompts and start new threads.",
    "Threads open without their conversation or composer, so this client cannot read or send messages. Agents keep running and threads stay saved.",
  ],
  "t3.markdown": [
    "Renders formatted text, code blocks, links and media in messages, plans, pull requests and file previews.",
    "Message and plan text is no longer shown in threads, pull requests and file previews until you turn it back on or a plugin replaces it. Your threads are not changed.",
  ],
  "t3.sidebar": [
    "The project and thread sidebar, and the navigation list in Settings.",
    "The thread sidebar and Settings navigation are hidden. Threads stay reachable from links and the command palette.",
  ],
  "t3.thread": [
    "Runs threads on the environment: agent turns, checkpoints, workflows, thread search and titles, plus the thread page layout.",
    "Threads cannot be loaded, started or continued, and background thread work such as pull request syncing stops. Saved threads are kept.",
  ],
  "t3.settings": [
    "The Settings pages, including this one.",
    "Settings pages are hidden, but your saved settings still apply. Use Plugin recovery (Ctrl/Cmd+Alt+P) to turn it back on.",
  ],
  "t3.diff": [
    "The diff panel and the per-turn diffs that show what each agent turn changed.",
    "The diff panel and turn diffs are unavailable. Checkpoints are still recorded and source control keeps working.",
  ],
  "t3.preview": [
    "The built-in browser for previewing local servers, with port discovery, preview tunnels and agent browser automation.",
    "The browser panel, port discovery and preview tunnels stop, and agents can no longer drive the browser.",
  ],
  "t3.canvas": [
    "The design canvas, where you and agents draw and edit designs together.",
    "The canvas panel and canvas uploads are unavailable. Existing canvas documents are kept.",
  ],
  "t3.file-preview": [
    "The panel that opens project files, images and documents for reading and editing.",
    "Files no longer open in a panel inside T3 Code. Files on disk are not affected.",
  ],
  "t3.pull-requests": [
    "Pull request pages, review panels and review guides for GitHub, GitLab, Bitbucket and Azure DevOps.",
    "Pull request pages and panels are hidden, and pull request reads, reviews and syncing stop. Local git keeps working.",
  ],
  "t3.usage": [
    "The Usage page with token, cost and provider rate-limit summaries.",
    "The Usage page and usage-limit readings are unavailable. Agents keep running normally.",
  ],
  "t3.connections": [
    "Remote access: T3 Connect, direct endpoints, linked environments and peer pairing, plus the Connections and Access settings.",
    "This environment stops offering T3 Connect and peer links, so clients connected that way may disconnect. The Connections and Access settings are hidden; local use keeps working.",
  ],
  "t3.providers": [
    "Installs, signs in to and configures agent providers, and provides the Providers settings.",
    "Every provider becomes unavailable for new turns and the Providers settings are hidden. Provider settings are kept.",
  ],
  "t3.provider.acpregistry": [
    "Adds agents installed from the ACP registry as providers that threads can run on.",
    "Agents from the ACP registry become unavailable and their threads cannot run new turns. Their settings and other providers are kept.",
  ],
  "t3.ui": [
    "The app layout, command palette, preview mini player and any interface not owned by another plugin.",
    "The app layout and command palette disappear. Use Plugin recovery (Ctrl/Cmd+Alt+P) to turn it back on.",
  ],
  "t3.persistence": [
    "Stores threads, projects, events, sessions and pairing links in the environment database.",
    "Cannot be disabled: the environment needs its database to run and to manage plugins.",
  ],
  "t3.auth": [
    "Signs clients in, pairs devices and checks what each session is allowed to do.",
    "Cannot be disabled: without it no client could connect or turn plugins back on.",
  ],
  "t3.http": [
    "Serves the web app, the environment API, assets, attachment uploads and the WebSocket connection.",
    "Cannot be disabled: every client reaches the environment through it.",
  ],
  "t3.mcp": [
    "The T3 Code MCP server, which gives agents tools for threads, worktrees, previews and other T3 Code features.",
    "Agents can no longer call T3 Code tools. Their own built-in tools keep working.",
  ],
  "t3.scheduler": [
    "Runs scheduled tasks and timed follow-ups, such as resuming a thread after a usage limit resets.",
    "Scheduled tasks and automatic resumes stop running. Saved schedules are kept and run again once it is back on.",
  ],
  "t3.git": [
    "Git and other version control: branch status, commits, worktrees, auto-pull and repository discovery.",
    "Branch status, git actions and worktree setup stop with a source-control-disabled error. Files and threads are not affected.",
  ],
  "t3.terminal": [
    "Integrated terminals that run shells and project scripts on the environment.",
    "Terminals cannot be opened. The command tools agents use themselves keep working.",
  ],
  "t3.projects": [
    "Project folders, workspace files and search, setup scripts, cloning and importing existing agent sessions.",
    "Projects cannot be added, cloned or searched, and workspace file access stops. Saved projects are kept.",
  ],
  "t3.server": [
    "Core environment services: settings, keybindings, processes, updates, telemetry and plugin management itself.",
    "Cannot be disabled: it runs the environment and manages plugins.",
  ],
  "t3.client": [
    "Connects web and desktop clients to environments and keeps their data in sync.",
    "Cannot be disabled: clients need it to reach environments and to recover plugins.",
  ],
  "t3.desktop": [
    "The desktop app's integration with the environment it hosts.",
    "Cannot be disabled: the desktop app needs it to host and recover this environment.",
  ],
  "t3.mobile": [
    "Runs the iOS and Android app's connection, navigation and native features.",
    "Cannot be disabled: the mobile app needs it to run.",
  ],
};

/** Bundled feature identities are shared across hosts; implementation stays in each client. */
export const BUILTIN_PLUGIN_MANIFESTS: readonly PluginManifest[] = (
  [
    ["t3.chat", "Chat"],
    ["t3.markdown", "Markdown"],
    ["t3.sidebar", "Sidebar"],
    ["t3.thread", "Thread"],
    ["t3.settings", "Settings"],
    ["t3.diff", "Diff"],
    ["t3.preview", "Browser preview"],
    ["t3.canvas", "Design canvas"],
    ["t3.file-preview", "File preview"],
    ["t3.pull-requests", "Pull requests"],
    ["t3.usage", "Usage"],
    ["t3.connections", "Connections"],
    ["t3.providers", "Provider management"],
    ["t3.provider.codex", "Codex"],
    ["t3.provider.claudeagent", "Claude"],
    ["t3.provider.cursor", "Cursor"],
    ["t3.provider.grok", "Grok"],
    ["t3.provider.opencode", "OpenCode"],
    ["t3.provider.antigravity", "Antigravity"],
    ["t3.provider.pi", "Pi"],
    ["t3.provider.acpregistry", "ACP registry"],
    ["t3.ui", "Interface"],
    ["t3.persistence", "Persistence"],
    ["t3.auth", "Authentication"],
    ["t3.http", "HTTP transport"],
    ["t3.mcp", "Agent tools"],
    ["t3.scheduler", "Scheduling"],
    ["t3.git", "Source control"],
    ["t3.terminal", "Terminal"],
    ["t3.projects", "Projects"],
    ["t3.server", "Server runtime"],
    ["t3.client", "Client runtime"],
    ["t3.desktop", "Desktop runtime"],
    ["t3.mobile", "Native client"],
  ] as const
).map(([id, name]) => {
  const text = BUILTIN_PLUGIN_TEXT[id];
  return {
    id,
    name,
    ...(text ? { description: text[0], whenDisabled: text[1] } : builtinProviderPluginText(name)),
    apiVersion: 1 as const,
    version: "1.0.0",
    sourceUrl: "https://github.com/pingdotgg/t3code",
    ...(id === "t3.canvas"
      ? { permissions: ["ui", "actions"] }
      : id.startsWith("t3.provider.")
        ? { permissions: ["server:providers"] }
        : {}),
  };
});
