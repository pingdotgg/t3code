import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";

import { readLoginShellVariables } from "../../os-jank.ts";
import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { readClaudeSettingsEnv } from "./ClaudeSkills.ts";

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Inherited env vars are not shell-expanded, so a literal `~` stays literal.
  const inherited = environment?.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (inherited.length > 0) {
    return path.resolve(inherited);
  }
  return path.resolve(path.join(home, ".claude"));
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const resolvedBaseEnv = baseEnv ?? process.env;
  const homePath = config.homePath.trim();
  if (homePath.length === 0) return resolvedBaseEnv;
  const resolvedHomePath = yield* resolveClaudeHomePath(config);
  return {
    ...resolvedBaseEnv,
    // Changing HOME hides macOS Keychain credentials; use CLAUDE_CONFIG_DIR to keep login access.
    CLAUDE_CONFIG_DIR: resolvedHomePath,
  };
});

// A Claude Code session that launched T3 exports these. A claude spawned with them acts as part of
// that session: its session id, messaging socket and token, and effort.
const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

// Claude Code's cloud backends, keyed by the switch that selects each, with the settings that
// backend reads. Model pins name a cloud deployment or inference profile, so they travel too.
const CLAUDE_CLOUD_BACKENDS = {
  CLAUDE_CODE_USE_BEDROCK: [
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_PROFILE",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  ],
  CLAUDE_CODE_USE_VERTEX: [
    "CLOUD_ML_REGION",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "ANTHROPIC_VERTEX_BASE_URL",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  ],
  CLAUDE_CODE_USE_FOUNDRY: [
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
    // Entra ID service principal, read by Azure's DefaultAzureCredential when no key is set.
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_CLIENT_CERTIFICATE_PATH",
    "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  ],
} as const;
const CLAUDE_CLOUD_SWITCHES = Object.keys(CLAUDE_CLOUD_BACKENDS) as Array<
  keyof typeof CLAUDE_CLOUD_BACKENDS
>;
const CLAUDE_MODEL_PINS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
] as const;
const CLAUDE_CLOUD_PROFILE_NAMES = [
  ...CLAUDE_CLOUD_SWITCHES,
  ...Object.values(CLAUDE_CLOUD_BACKENDS).flat(),
  ...CLAUDE_MODEL_PINS,
];

const CLAUDE_EXPLICIT_ACCOUNT_NAMES = [
  ...CLAUDE_CLOUD_SWITCHES,
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
];

// Claude Code's own reading of a switch: "0" or "false" leaves the backend off.
const isClaudeEnvTruthy = (value: string | undefined) =>
  ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");

/**
 * A desktop, WSL or service launch reads no shell profile, so a cloud backend exported there leaves
 * Claude on first-party Anthropic, signed out. Only when neither the instance, the host nor Claude's
 * settings pick a backend or endpoint does the profile's choice apply, and only its settings come along.
 */
const withProfileCloudBackend = Effect.fn("withProfileCloudBackend")(function* (
  environment: NodeJS.ProcessEnv,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  settingsEnv: Partial<
    Record<(typeof CLAUDE_CLOUD_SWITCHES)[number] | "ANTHROPIC_BASE_URL", unknown>
  >,
) {
  // A backend, endpoint or credential chosen anywhere else, even a switch of "0" or a secret not
  // yet resolved, is that layer's choice; the profile does not override it.
  const instanceNames = new Set(instanceEnvironment?.map((variable) => variable.name));
  if (
    CLAUDE_CLOUD_SWITCHES.some((name) => environment[name] || settingsEnv[name] !== undefined) ||
    CLAUDE_EXPLICIT_ACCOUNT_NAMES.some((name) => instanceNames.has(name)) ||
    environment.ANTHROPIC_BASE_URL ||
    settingsEnv.ANTHROPIC_BASE_URL
  ) {
    return environment;
  }
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (spawner._tag === "None") return environment;
  const shell = yield* readLoginShellVariables(CLAUDE_CLOUD_PROFILE_NAMES).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
  );
  const selected = CLAUDE_CLOUD_SWITCHES.filter((name) => isClaudeEnvTruthy(shell[name]));
  if (selected.length === 0) return environment;
  const next: NodeJS.ProcessEnv = { ...environment };
  for (const name of [
    ...selected,
    ...selected.flatMap((name) => CLAUDE_CLOUD_BACKENDS[name]),
    ...CLAUDE_MODEL_PINS,
  ]) {
    if (next[name] === undefined && shell[name] !== undefined) next[name] = shell[name];
  }
  return next;
});

/**
 * Base env for the Claude processes T3 Code runs, before `makeClaudeEnvironment`.
 * Claude Code reads its entrypoint from the process env, not its settings `env`, so T3 Code applies that override itself.
 */
export const mergeClaudeProcessEnvironment = Effect.fn("mergeClaudeProcessEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "enabled">,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
) {
  const baseEnvironment: NodeJS.ProcessEnv = {
    ...hostEnvironment,
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
    // Undocumented. Without it Claude Code does not declare MCP Apps support to MCP servers, and
    // servers that check for it leave out their app-only tools.
    CLAUDE_CODE_MCP_APPS_HOST: "1",
  };
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) delete baseEnvironment[name];
  // The desktop runs the server as Node through Electron. Commands Claude runs inherit its env, so
  // an Electron app they start (T3 Code itself, VS Code) would run as Node and exit.
  delete baseEnvironment.ELECTRON_RUN_AS_NODE;
  const environment = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(instanceEnvironment, baseEnvironment),
  );
  // A turned-off Claude never runs, so its settings stay unread.
  if (!config.enabled) return environment;
  const settingsEnv = yield* readClaudeSettingsEnv(config, undefined, environment);
  const withBackend = yield* withProfileCloudBackend(environment, instanceEnvironment, settingsEnv);
  return settingsEnv.CLAUDE_CODE_ENTRYPOINT
    ? { ...withBackend, CLAUDE_CODE_ENTRYPOINT: settingsEnv.CLAUDE_CODE_ENTRYPOINT }
    : withBackend;
});

/** managed-mcp.json excludes other MCP config and forbids --strict-mcp-config; omit the flag when present. */
export const hasClaudeManagedMcpConfig = Effect.fn("hasClaudeManagedMcpConfig")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const managedMcpConfigPath =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
      : platform === "win32"
        ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
        : "/etc/claude-code/managed-mcp.json";
  return yield* fileSystem.exists(managedMcpConfigPath).pipe(Effect.orElseSucceed(() => false));
});

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads back to
// <main>/.git. A bare repository has no main checkout, so its worktree keeps its own file.
// Untraced because claudeLocalSettingsDirectory already owns the span.
const mainCheckoutRoot = Effect.fnUntraced(function* (checkout: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(checkout, ".git")).pipe(
    Effect.flatMap((pointer) => {
      const gitDir = parseGitfileTarget(pointer);
      if (gitDir === undefined) return Effect.succeed(checkout);
      const worktreeGitDir = path.resolve(checkout, gitDir);
      return fileSystem.readFileString(path.join(worktreeGitDir, "commondir")).pipe(
        Effect.map((commonDir) => {
          const common = path.resolve(worktreeGitDir, commonDir.trim());
          return path.basename(common) === ".git" ? path.dirname(common) : checkout;
        }),
      );
    }),
    Effect.orElseSucceed(() => checkout),
  );
});

// Claude Code keeps .claude/settings.local.json at the repository root, or in cwd outside a
// repository, on Windows, or when the root is home or its ownership cannot be verified.
export const claudeLocalSettingsDirectory = Effect.fn("claudeLocalSettingsDirectory")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return cwd;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const isCheckout = yield* fileSystem
      .exists(path.join(directory, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isCheckout) {
      const root = yield* mainCheckoutRoot(directory);
      const uid = yield* HostProcess.UserId;
      if (root === cwd || root === (yield* HostProcess.HomeDirectory) || uid === undefined)
        return cwd;
      // Claude checks the directory itself and the two entries within it. Only .claude is optional.
      const local = path.join(root, ".claude");
      for (const entry of [root, path.join(root, ".git"), local]) {
        const stat = entry === root ? fileSystem.stat(entry) : fileSystem.lstat(entry);
        const owned = yield* stat.pipe(
          Effect.match({
            onFailure: (error) => entry === local && error.reason._tag === "NotFound",
            onSuccess: (info) => Option.contains(info.uid, uid),
          }),
        );
        if (!owned) return cwd;
      }
      return root;
    }
    if (path.dirname(directory) === directory) return cwd;
  }
});

export const decodeClaudeEnvSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

// Highest precedence first, including the main checkout's local settings for linked worktrees.
export const claudeProjectSettingsPaths = Effect.fn("claudeProjectSettingsPaths")(function* (
  cwd: string | null,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sources?: readonly string[],
) {
  if (cwd === null) return [];
  const project =
    sources === undefined || sources.includes("project")
      ? [path.join(cwd, ".claude", "settings.json")]
      : [];
  if (sources !== undefined && !sources.includes("local")) return project;
  const local = yield* claudeLocalSettingsDirectory(cwd).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  return [
    path.join(local, ".claude", "settings.local.json"),
    ...(local === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
    ...project,
  ];
});

// Only identify the credential. Project env must never be applied to machine-wide probes.
export const readClaudeProjectOAuthToken = Effect.fn("readClaudeProjectOAuthToken")(function* (
  cwd: string | null,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  sources: readonly string[],
) {
  for (const file of yield* claudeProjectSettingsPaths(cwd, fileSystem, path, sources)) {
    const raw = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) continue;
    const settings = decodeClaudeEnvSettings(raw);
    const token =
      settings._tag === "Some" ? settings.value.env?.CLAUDE_CODE_OAUTH_TOKEN : undefined;
    if (typeof token === "string") return token;
  }
  return undefined;
});

// Only keys use the real path: the spawn keeps the literal path, which names the Keychain login.
const canonicalClaudeHomePath = Effect.fn("canonicalClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
  return yield* fileSystem
    .realPath(resolvedHomePath)
    .pipe(Effect.orElseSucceed(() => resolvedHomePath));
});

/** Names the login, which lives in the home. Signing in or out stops every session under this key. */
export const makeClaudeCredentialKey = Effect.fn("makeClaudeCredentialKey")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
  return `claude:home:${yield* canonicalClaudeHomePath(config, environment)}`;
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Resuming needs only the session files, so instances whose homes or `projects` folders are linked
    // to one place can resume each other's sessions even when each keeps its own login.
    const sessionsPath = yield* fileSystem
      .realPath(path.join(yield* resolveClaudeHomePath(config, environment), "projects"))
      .pipe(
        // A new home has no `projects` folder until its first session.
        Effect.catch(() =>
          canonicalClaudeHomePath(config, environment).pipe(
            Effect.map((home) => path.join(home, "projects")),
          ),
        ),
      );
    return `claude:sessions:${sessionsPath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    return `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}`;
  },
);

/** Separate spawn env from login commands to preserve literal paths, including relative inherited values. */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
}): string => {
  const configuration =
    input.configDir !== undefined
      ? ` from ${quotePath(input.cwd)}, with CLAUDE_CONFIG_DIR set to ${quotePath(input.configDir)}`
      : "";
  return `Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run \`claude auth login\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};
