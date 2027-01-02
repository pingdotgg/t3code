import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseCliArgs, tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import { claudeAccountConfigPath, readClaudeOauthAccount } from "../claudeResetCredits.ts";
import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { quoteColonPlainScalars, quoteSpecialValues } from "./skillFrontmatter.ts";

type ClaudeSkillScope = "user" | "project";

type ClaudeSkillRoot = {
  readonly directory: string;
  readonly scope: ClaudeSkillScope;
  readonly prefix?: string;
  readonly synced?: boolean;
};

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
      readonly addsSessionHooks?: true;
    };

/** Claude accepts YAML 1.1 booleans that this YAML 1.2 parser leaves as strings or numbers. */
function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

type ParseYamlDocument = typeof import("yaml").parse;

function parseSkillFrontmatter(
  frontmatter: string,
  parseYamlDocument: ParseYamlDocument,
): SkillFrontmatter {
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    const repaired = quoteColonPlainScalars(frontmatter);
    try {
      parsed = parseYamlDocument(repaired);
    } catch {
      try {
        parsed = parseYamlDocument(quoteSpecialValues(repaired));
      } catch {
        return { kind: "malformed" };
      }
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return {
    kind: "parsed",
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
    // Claude ignores hooks written as a list. A forked skill's hooks end with its own agent.
    ...(typeof record.hooks === "object" &&
    record.hooks !== null &&
    !Array.isArray(record.hooks) &&
    Object.keys(record.hooks).length > 0 &&
    record.context !== "fork"
      ? { addsSessionHooks: true }
      : {}),
  };
}

// A caller-supplied environment is a plain object, without Windows' case-insensitive keys.
function windowsEnvironmentValue(environment: NodeJS.ProcessEnv, name: string) {
  const key = name.toLowerCase();
  return Object.entries(environment)
    .find(([candidate]) => candidate.toLowerCase() === key)?.[1]
    ?.trim();
}

function claudeManagedDirectory(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode";
  }
  if (platform === "win32") {
    const programFiles = windowsEnvironmentValue(environment, "ProgramFiles");
    return programFiles ? path.join(programFiles, "ClaudeCode") : undefined;
  }
  return "/etc/claude-code";
}

export function claudeManagedSettingsPaths(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const managedDirectory = claudeManagedDirectory(path, platform, environment);
  const programData =
    platform === "win32" ? windowsEnvironmentValue(environment, "ProgramData") : undefined;
  return [
    ...(programData ? [path.join(programData, "ClaudeCode", "managed-settings.json")] : []),
    ...(managedDirectory ? [path.join(managedDirectory, "managed-settings.json")] : []),
  ];
}

/** Claude Code settings files, lowest precedence first. `--settings` ranks just below the managed ones. */
function claudeSettingsPaths(
  path: Path.Path,
  configDirPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  repositoryRoot?: string,
): ReadonlyArray<string> {
  const root = repositoryRoot !== undefined && repositoryRoot !== cwd ? repositoryRoot : undefined;
  return [
    path.join(configDirPath, "settings.json"),
    ...(cwd
      ? [
          path.join(cwd, ".claude", "settings.json"),
          path.join(cwd, ".claude", "settings.local.json"),
        ]
      : []),
    ...(root ? [path.join(root, ".claude", "settings.local.json")] : []),
    ...claudeManagedSettingsPaths(path, platform, environment),
  ];
}

// A message to Claude waits for discovery, and each read waits for a turn of the event loop. Reads run
// side by side; precedence comes from applying their results in order.
const DISCOVERY_CONCURRENCY = 16;
// Shared by every discovery, since many threads can start at once and a read that finds no free file
// descriptor would hide a skill.
const openFiles = Semaphore.makeUnsafe(64);

const readDiscoveryFile = Effect.fnUntraced(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* openFiles.withPermits(1)(fileSystem.readFileString(filePath));
});

// Untraced: skill discovery resolves every distinct plugin project path, too often for spans.
const findRepositoryRoot = Effect.fnUntraced(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(cwd);
  while (true) {
    const isRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isRoot) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
});

const findPluginRepositoryRoot = Effect.fnUntraced(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* findRepositoryRoot(cwd);
  if (root === undefined) return undefined;
  const gitFile = yield* readDiscoveryFile(path.join(root, ".git")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  const gitFileTarget = parseGitfileTarget(gitFile);
  if (gitFileTarget === undefined) return root;
  const gitDirectory = path.resolve(root, gitFileTarget);
  const commonFile = yield* readDiscoveryFile(path.join(gitDirectory, "commondir")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  const worktreeFile = yield* readDiscoveryFile(path.join(gitDirectory, "gitdir")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  if (!commonFile.trim() || !worktreeFile.trim()) return root;
  const commonDirectory = path.resolve(gitDirectory, commonFile.trim());
  const backlinkPath = yield* fileSystem
    .realPath(path.resolve(gitDirectory, worktreeFile.trim()))
    .pipe(Effect.orElseSucceed(() => undefined));
  const worktreeGitPath = yield* fileSystem
    .realPath(path.join(root, ".git"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (
    path.dirname(gitDirectory) !== path.join(commonDirectory, "worktrees") ||
    backlinkPath === undefined ||
    backlinkPath !== worktreeGitPath
  ) {
    return root;
  }
  // Claude shares plugin install records across linked worktrees, using their common repository.
  return path.basename(commonDirectory) === ".git"
    ? path.dirname(commonDirectory)
    : commonDirectory;
});

/**
 * The CLI validates the whole map, not each entry: verified against it, one
 * entry with an unknown value (or a boolean) makes it drop every override in
 * that file, so this schema does the same rather than applying the valid
 * siblings the CLI ignores.
 */
const SkillOverrideValue = Schema.Literals(["on", "name-only", "user-invocable-only", "off"]);
export const SkillOverrides = Schema.Record(Schema.String, SkillOverrideValue);

// Lenient because these settings files are hand-edited and Claude Code itself
// tolerates comments and trailing commas in them.
const SkillSettings = Schema.Struct({
  skillOverrides: Schema.optional(SkillOverrides),
  enabledPlugins: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  syncClaudeAiPlugins: Schema.optional(Schema.Unknown),
  syncClaudeAiSkills: Schema.optional(Schema.Unknown),
  strictPluginOnlyCustomization: Schema.optional(Schema.Unknown),
  strictKnownMarketplaces: Schema.optional(Schema.Unknown),
  blockedMarketplaces: Schema.optional(Schema.Unknown),
});
const decodeSkillSettings = Schema.decodeUnknownEffect(fromLenientJson(SkillSettings));
const decodeLaunchArgSkillSettings = Schema.decodeUnknownEffect(SkillSettings);

const LOCKABLE_CUSTOMIZATIONS = new Set<unknown>(["agents", "hooks", "mcp", "skills"]);
const isSkillsDirSource = Schema.is(Schema.Struct({ source: Schema.Literal("skills-dir") }));

/** Claude treats an invalid lock or allowlist in managed settings as restrictive. */
function blocksSkillsDirPlugins(managed: typeof SkillSettings.Type): boolean {
  const locked = managed.strictPluginOnlyCustomization ?? false;
  const allowed = managed.strictKnownMarketplaces ?? undefined;
  const blocked = managed.blockedMarketplaces;
  return (
    (Array.isArray(locked)
      ? locked.some((kind) => LOCKABLE_CUSTOMIZATIONS.has(kind))
      : locked !== false) ||
    (allowed !== undefined && !(Array.isArray(allowed) && allowed.some(isSkillsDirSource))) ||
    (Array.isArray(blocked) && blocked.some(isSkillsDirSource))
  );
}

type SkillOverride = {
  readonly enabled: boolean;
  readonly userInvocationOnly: boolean;
};

function parseSkillOverride(value: typeof SkillOverrideValue.Type): SkillOverride {
  switch (value) {
    case "off":
      return { enabled: false, userInvocationOnly: false };
    case "user-invocable-only":
      return { enabled: true, userInvocationOnly: true };
    case "on":
    case "name-only":
      return { enabled: true, userInvocationOnly: false };
  }
}

const readSkillSettings = Effect.fn("readSkillSettings")(function* (
  configDirPath: string,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
  launchArgs: string,
  repositoryRoot: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const overridesByName = new Map<string, SkillOverride>();
  const enabledPlugins = new Map<string, boolean>();
  const managedPluginNames = new Set<string>();
  const managedPaths = new Set(claudeManagedSettingsPaths(path, platform, environment));
  let syncedPluginsHidden = false;
  let syncedSkillsHidden = false;
  let skillsDirPluginsBlocked = false;
  const projectSettingsPath =
    cwd === undefined ? undefined : path.join(cwd, ".claude", "settings.json");

  const readSettingsFile = Effect.fnUntraced(function* (settingsPath: string) {
    const contents = yield* readDiscoveryFile(settingsPath).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (contents === undefined) return undefined;
    return yield* decodeSkillSettings(contents).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("claude settings file is unreadable; ignoring skill settings", {
          path: settingsPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
  });
  // The turn reports an unreadable --settings value; discovery ignores it.
  const launchArgSettings = yield* readClaudeLaunchArgSettings({
    settings: { launchArgs },
    cwd: cwd ?? null,
    fileSystem,
    path,
  }).pipe(
    Effect.flatMap((settings) => decodeLaunchArgSkillSettings(settings ?? {})),
    Effect.orElseSucceed(() => undefined),
  );
  const settingsPaths = claudeSettingsPaths(
    path,
    configDirPath,
    cwd,
    platform,
    environment,
    repositoryRoot,
  );

  const layers = yield* Effect.forEach(
    [
      ...settingsPaths.filter((candidate) => !managedPaths.has(candidate)),
      "--settings",
      ...managedPaths,
    ],
    (settingsPath) =>
      (settingsPath === "--settings"
        ? Effect.succeed(launchArgSettings)
        : readSettingsFile(settingsPath)
      ).pipe(Effect.map((parsed) => ({ settingsPath, parsed }))),
    { concurrency: DISCOVERY_CONCURRENCY },
  );
  for (const { settingsPath, parsed } of layers) {
    if (parsed !== undefined && managedPaths.has(settingsPath) && blocksSkillsDirPlugins(parsed)) {
      skillsDirPluginsBlocked = true;
    }
    for (const [name, value] of Object.entries(parsed?.skillOverrides ?? {})) {
      overridesByName.set(name, parseSkillOverride(value));
    }
    for (const [key, enabled] of Object.entries(parsed?.enabledPlugins ?? {})) {
      if (typeof enabled === "boolean") {
        enabledPlugins.set(key, enabled);
        if (managedPaths.has(settingsPath) && key.includes("@")) {
          managedPluginNames.add(pluginNameKey(key.slice(0, key.indexOf("@"))));
        }
      } else {
        // Extended formats replace lower-precedence values without enabling the plugin here.
        enabledPlugins.delete(key);
      }
    }
    // Claude ignores this switch in shared project settings, and honors only false.
    if (parsed?.syncClaudeAiPlugins === false && settingsPath !== projectSettingsPath) {
      syncedPluginsHidden = true;
    }
    if (parsed?.syncClaudeAiSkills === false && settingsPath !== projectSettingsPath) {
      syncedSkillsHidden = true;
    }
  }

  return {
    skillOverrides: overridesByName,
    enabledPlugins,
    managedPluginNames,
    syncedPluginsHidden,
    syncedSkillsHidden,
    skillsDirPluginsBlocked,
  };
});

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodeInstalledPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    scope: Schema.Literals(["user", "project", "local", "managed"]),
    installPath: Schema.NonEmptyString,
    projectPath: Schema.optional(Schema.NonEmptyString),
  }),
);
const PluginManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optional(Schema.NonEmptyString),
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    defaultEnabled: Schema.optional(Schema.Unknown),
  }),
);
const KnownMarketplaces = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeKnownMarketplace = Schema.decodeUnknownOption(
  Schema.Struct({
    installLocation: Schema.NonEmptyString,
    source: Schema.optional(Schema.Struct({ source: Schema.String })),
  }),
);
const MarketplaceManifest = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const MarketplaceEntry = Schema.Struct({
  name: Schema.String,
  source: Schema.Unknown,
  skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
});
type MarketplaceEntry = typeof MarketplaceEntry.Type;
const decodeMarketplaceEntry = Schema.decodeUnknownOption(MarketplaceEntry);

const SyncedPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeSyncedPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    pluginId: Schema.String,
    name: Schema.String,
    generation: Schema.optional(Schema.Number),
  }),
);
const ACCOUNT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Claude compares plugin names case-insensitively. */
function pluginNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Claude's folder for a synced row: reserved characters become `_`, trailing dots and spaces go. */
function syncedPluginDirectoryName(name: string): string {
  const replaced = name.replace(/[<>:"|?*\\/]/g, "_");
  let end = replaced.length;
  while (end > 0 && (replaced[end - 1] === "." || replaced[end - 1] === " ")) end--;
  return replaced.slice(0, end);
}

function isInsideDirectory(path: Path.Path, directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const readPluginManifest = Effect.fn("readPluginManifest")(function* (pluginPath: string) {
  const path = yield* Path.Path;
  return yield* readDiscoveryFile(path.join(pluginPath, ".claude-plugin", "plugin.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PluginManifest)),
    Effect.orElseSucceed(() => undefined),
  );
});

/** Declared skill folders that exist inside the install, through symlinks too, as the native loader requires. */
const containedSkillDirectories = Effect.fn("containedSkillDirectories")(function* (
  installPath: string,
  declared: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalInstallPath = yield* fileSystem
    .realPath(installPath)
    .pipe(Effect.orElseSucceed(() => undefined));
  const directories: Array<string> = [];
  for (const relative of declared) {
    const directory = path.resolve(installPath, relative);
    if (!isInsideDirectory(path, installPath, directory) || canonicalInstallPath === undefined) {
      continue;
    }
    const canonicalDirectory = yield* fileSystem
      .realPath(directory)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      canonicalDirectory !== undefined &&
      isInsideDirectory(path, canonicalInstallPath, canonicalDirectory)
    ) {
      directories.push(directory);
    }
  }
  return directories;
});

const pluginSkillRoots = Effect.fn("pluginSkillRoots")(function* (
  installPath: string,
  scope: ClaudeSkillScope,
  prefix: string,
  manifest: typeof PluginManifest.Type | undefined,
  entrySkills?: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultDirectory = path.join(installPath, "skills");
  // A root-sourced marketplace entry's skills list replaces the plugin's skills; `./` means skills/.
  const entryDirectories =
    entrySkills === undefined ? [] : yield* containedSkillDirectories(installPath, entrySkills);
  if (entryDirectories.length > 0) {
    return entryDirectories.map((directory) => ({
      directory: directory === installPath ? defaultDirectory : directory,
      scope,
      prefix,
    }));
  }
  const roots: Array<ClaudeSkillRoot> = [];
  const hasDefaultDirectory = yield* fileSystem
    .exists(defaultDirectory)
    .pipe(Effect.orElseSucceed(() => false));
  if (hasDefaultDirectory) roots.push({ directory: defaultDirectory, scope, prefix });
  const declared = manifest?.skills;
  if (declared === undefined && !hasDefaultDirectory) {
    const hasRootSkill = yield* fileSystem
      .exists(path.join(installPath, "SKILL.md"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasRootSkill) roots.push({ directory: installPath, scope, prefix });
  }
  const declaredDirectories = yield* containedSkillDirectories(
    installPath,
    typeof declared === "string" ? [declared] : (declared ?? []),
  );
  for (const directory of declaredDirectories) roots.push({ directory, scope, prefix });
  return roots;
});

/** The `<org>_<account>` folder Claude syncs the signed-in account's claude.ai plugins into. */
const resolveSyncedPluginBucket = Effect.fn("resolveSyncedPluginBucket")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const accountConfigPath = yield* claudeAccountConfigPath(
    config.homePath.trim() || environment.CLAUDE_CONFIG_DIR?.trim() ? configDirPath : undefined,
  );
  const account = yield* readClaudeOauthAccount(accountConfigPath);
  const organizationId = environment.CLAUDE_CODE_ORGANIZATION_UUID ?? account?.organizationUuid;
  // A stored claude.ai login names its own account; an injected token uses the env account.
  const environmentAccountId = environment.CLAUDE_CODE_ACCOUNT_UUID;
  const accountId =
    account !== undefined && !environment.CLAUDE_CODE_OAUTH_TOKEN
      ? typeof account.accountUuid === "string"
        ? account.accountUuid
        : undefined
      : environmentAccountId && ACCOUNT_UUID_PATTERN.test(environmentAccountId)
        ? environmentAccountId
        : "unbound";
  if (
    !organizationId ||
    !accountId ||
    !ACCOUNT_UUID_PATTERN.test(organizationId) ||
    (accountId !== "unbound" && !ACCOUNT_UUID_PATTERN.test(accountId))
  ) {
    return undefined;
  }
  return `${organizationId.toLowerCase()}_${accountId.toLowerCase()}`;
});

/** A plugin folder itself, or else the manifest-bearing plugins directly inside it. */
const expandInlinePluginDirectory = Effect.fn("expandInlinePluginDirectory")(function* (
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (candidate: string) =>
    fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
  for (const component of [path.join(".claude-plugin", "plugin.json"), "skills", "SKILL.md"]) {
    if (yield* exists(path.join(directory, component))) return [directory];
  }
  const children = yield* fileSystem.readDirectoryEntries(directory).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  return yield* Effect.filter(
    [...children].sort().map((child) => path.join(directory, child)),
    (child) => exists(path.join(child, ".claude-plugin", "plugin.json")),
  );
});

/**
 * Plugin folders Claude Code loads inline, from --plugin-dir launch arguments and then
 * CLAUDE_CODE_PLUGIN_DIRS, and their plugin names.
 */
const discoverInlinePluginSkillRoots = Effect.fn("discoverInlinePluginSkillRoots")(function* (
  launchArgPluginDirectories: ReadonlyArray<string>,
  environmentPluginDirectories: string | undefined,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  managedPluginNames: ReadonlySet<string>,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const roots: Array<ClaudeSkillRoot> = [];
  const names = new Set<string>();
  const seen = new Set<string>();
  const directories = [
    // Claude resolves a relative --plugin-dir against its cwd and expands no `~` in it.
    ...launchArgPluginDirectories
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => path.resolve(cwd ?? ".", directory)),
    // Claude skips relative CLAUDE_CODE_PLUGIN_DIRS entries rather than resolving them.
    ...(environmentPluginDirectories ?? "")
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => expandHomePath(entry.trim(), home))
      .filter((directory) => directory && path.isAbsolute(directory))
      .map((directory) => path.resolve(directory)),
  ];
  for (const directory of directories) {
    for (const installPath of yield* expandInlinePluginDirectory(directory)) {
      if (seen.has(installPath)) continue;
      seen.add(installPath);
      const manifest = yield* readPluginManifest(installPath);
      const prefix = manifest?.name ?? path.basename(installPath);
      // A `<name>@inline` setting wins; otherwise the manifest's `defaultEnabled` decides.
      const setting = enabledPlugins.get(`${prefix}@inline`);
      if (setting === false || (setting === undefined && manifest?.defaultEnabled === false)) {
        continue;
      }
      // Managed enabledPlugins entries, true or false, lock the name against inline copies.
      if (managedPluginNames.has(pluginNameKey(prefix))) continue;
      names.add(pluginNameKey(prefix));
      roots.push(...(yield* pluginSkillRoots(installPath, "user", prefix, manifest)));
    }
  }
  return { roots, names };
});

/** Folders in the personal skills directory that Claude adopts as `<name>@skills-dir` plugins. */
const readSkillsDirPlugins = Effect.fn("readSkillsDirPlugins")(function* (
  configDirPath: string,
  enabledPlugins: ReadonlyMap<string, boolean>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(configDirPath, "skills");
  const entries = yield* fileSystem.readDirectoryEntries(directory).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const plugins = yield* Effect.forEach(
    entries.filter((entry) => !entry.startsWith(".") && entry !== "synced").sort(),
    (entry) => {
      const pluginPath = path.join(directory, entry);
      return readPluginManifest(pluginPath).pipe(
        Effect.map((manifest) => ({ pluginPath, manifest })),
      );
    },
    { concurrency: 16 },
  );
  return plugins.flatMap(({ pluginPath, manifest }) => {
    const name = manifest?.name;
    const defaultEnabled = manifest?.defaultEnabled ?? true;
    // Unlike other plugins, Claude skips these when the manifest is missing or invalid.
    if (name === undefined || typeof defaultEnabled !== "boolean") return [];
    return (enabledPlugins.get(`${name}@skills-dir`) ?? defaultEnabled)
      ? [{ pluginPath, name, manifest }]
      : [];
  });
});

const discoverPluginSkillRoots = Effect.fn("discoverPluginSkillRoots")(function* (
  configDirPath: string,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  inlinePluginNames: ReadonlySet<string>,
  managedPluginNames: ReadonlySet<string>,
  skillsDirPluginsBlocked: boolean,
  syncedBucket: string | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const pluginDirectory = environment.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  const pluginsPath = pluginDirectory
    ? path.resolve(cwd ?? ".", expandHomePath(pluginDirectory, home))
    : path.join(configDirPath, "plugins");
  const installed = yield* readDiscoveryFile(path.join(pluginsPath, "installed_plugins.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
    Effect.orElseSucceed(() => undefined),
  );
  const roots: Array<ClaudeSkillRoot> = [];
  // An enabled inline plugin replaces installed and synced plugins of the same name.
  const claimedPluginNames = new Set(inlinePluginNames);
  // The CLI's process.cwd() resolves symlinks; registry projectPath values remain lexical.
  const workspace =
    cwd === undefined
      ? undefined
      : yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  // Install records repeat project paths, often hundreds of times per discovery.
  const projectRepositoryRoots = new Map<
    string,
    Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path>
  >();
  const repositoryRoot =
    workspace === undefined ? undefined : yield* findPluginRepositoryRoot(workspace);
  const knownMarketplaces = yield* readDiscoveryFile(
    path.join(pluginsPath, "known_marketplaces.json"),
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(KnownMarketplaces)),
    Effect.orElseSucceed((): Record<string, unknown> => ({})),
  );
  const readMarketplace = Effect.fnUntraced(function* (marketplace: string) {
    const known = Option.getOrUndefined(decodeKnownMarketplace(knownMarketplaces[marketplace]));
    const manifest =
      known === undefined
        ? undefined
        : yield* readDiscoveryFile(
            path.join(known.installLocation, ".claude-plugin", "marketplace.json"),
          ).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(MarketplaceManifest)),
            Effect.orElseSucceed(() => undefined),
          );
    const entries = new Map<string, MarketplaceEntry>();
    for (const candidate of manifest?.plugins ?? []) {
      const entry = Option.getOrUndefined(decodeMarketplaceEntry(candidate));
      if (entry !== undefined && !entries.has(entry.name)) entries.set(entry.name, entry);
    }
    return {
      directory: known?.source?.source === "directory" ? known.installLocation : undefined,
      entries,
    };
  });
  const marketplaces = new Map<string, ReturnType<typeof readMarketplace>>();
  const readMarketplaceEntry = Effect.fnUntraced(function* (marketplace: string, plugin: string) {
    let load = marketplaces.get(marketplace);
    if (load === undefined) {
      load = yield* Effect.cached(readMarketplace(marketplace));
      marketplaces.set(marketplace, load);
    }
    const cached = yield* load;
    const entry = cached.entries.get(plugin);
    if (entry === undefined || typeof entry.source !== "string") return {};
    // Claude loads a local-folder marketplace's relative-source plugin from the folder, not the cache.
    const sourcePath =
      cached.directory === undefined ? undefined : path.resolve(cached.directory, entry.source);
    const livePath =
      sourcePath !== undefined &&
      cached.directory !== undefined &&
      isInsideDirectory(path, cached.directory, sourcePath)
        ? sourcePath
        : undefined;
    // Claude applies an entry's skills list only when the entry's source is the marketplace root.
    const isRootSource = entry.source
      .split(/[\\/]/)
      .every((segment) => segment === "" || segment === ".");
    const entrySkills =
      entry.skills === undefined || !isRootSource
        ? undefined
        : typeof entry.skills === "string"
          ? [entry.skills]
          : entry.skills;
    return { livePath, entrySkills };
  });

  const readInstalledPlugin = Effect.fnUntraced(function* (
    key: string,
    entries: ReadonlyArray<unknown>,
  ) {
    const applicable = yield* Effect.filter(
      entries.flatMap((entry) => Option.toArray(decodeInstalledPlugin(entry))),
      (record) =>
        Effect.gen(function* () {
          if (record.scope === "user" || record.scope === "managed") return true;
          if (record.projectPath === undefined || workspace === undefined) return false;
          const projectPath = path.resolve(record.projectPath);
          if (projectPath === workspace) return true;
          if (repositoryRoot === undefined) return false;
          let projectRoot = projectRepositoryRoots.get(projectPath);
          if (projectRoot === undefined) {
            projectRoot = yield* Effect.cached(findPluginRepositoryRoot(projectPath));
            projectRepositoryRoots.set(projectPath, projectRoot);
          }
          return (yield* projectRoot) === repositoryRoot;
        }),
    );
    // The native loader keeps registry order, preferring the first install that exists.
    const existing = yield* Effect.findFirst(applicable, (record) =>
      fileSystem
        .exists(path.resolve(cwd ?? ".", record.installPath))
        .pipe(Effect.orElseSucceed(() => false)),
    );
    const install = Option.getOrElse(existing, () => applicable[0]);
    if (!install) return undefined;
    const scope = install.scope === "user" || install.scope === "managed" ? "user" : "project";
    const separator = key.lastIndexOf("@");
    const { livePath, entrySkills } =
      separator > 0
        ? yield* readMarketplaceEntry(key.slice(separator + 1), key.slice(0, separator))
        : {};
    const liveExists =
      livePath !== undefined &&
      (yield* fileSystem.exists(livePath).pipe(Effect.orElseSucceed(() => false)));
    const installPath = liveExists ? livePath : path.resolve(cwd ?? ".", install.installPath);
    const manifest = yield* readPluginManifest(installPath);
    const prefix = manifest?.name ?? key.split("@")[0];
    if (!prefix || inlinePluginNames.has(pluginNameKey(prefix))) return undefined;
    return {
      // A registry record whose install is gone loads nothing and claims no namespace.
      claimedName: Option.isSome(existing) ? pluginNameKey(prefix) : undefined,
      roots: yield* pluginSkillRoots(installPath, scope, prefix, manifest, entrySkills),
    };
  });
  const installedPlugins = yield* Effect.forEach(
    Object.entries(installed?.plugins ?? {})
      .filter(([key]) => enabledPlugins.get(key) === true)
      .sort(),
    ([key, entries]) => readInstalledPlugin(key, entries),
    { concurrency: DISCOVERY_CONCURRENCY },
  );
  for (const plugin of installedPlugins) {
    if (plugin === undefined) continue;
    if (plugin.claimedName !== undefined) claimedPluginNames.add(plugin.claimedName);
    roots.push(...plugin.roots);
  }

  const skillsDirPlugins = skillsDirPluginsBlocked
    ? []
    : yield* readSkillsDirPlugins(configDirPath, enabledPlugins);
  for (const { pluginPath, name, manifest } of skillsDirPlugins) {
    const key = pluginNameKey(name);
    if (claimedPluginNames.has(key) || managedPluginNames.has(key)) continue;
    claimedPluginNames.add(key);
    const pluginRoots = yield* pluginSkillRoots(pluginPath, "user", name, manifest);
    // The folder's own SKILL.md is already an ordinary personal skill.
    roots.push(...pluginRoots.filter((root) => root.directory !== pluginPath));
  }
  if (syncedBucket === undefined) return roots;

  const syncedPath = path.join(configDirPath, "plugins", "synced");
  const bucketPath = path.join(syncedPath, syncedBucket);
  const disabledSyncedPlugins = new Set(
    [...enabledPlugins].flatMap(([pluginKey, enabled]) =>
      !enabled && pluginKey.endsWith("@synced") ? [pluginNameKey(pluginKey.slice(0, -7))] : [],
    ),
  );
  const hasBucketMarker = yield* fileSystem
    .exists(path.join(syncedPath, `.bucket-${syncedBucket}`))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasBucketMarker) return roots;
  const synced = yield* readDiscoveryFile(path.join(bucketPath, "manifest.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SyncedPlugins)),
    Effect.orElseSucceed(() => undefined),
  );
  for (const row of synced?.plugins ?? []) {
    const plugin = Option.getOrUndefined(decodeSyncedPlugin(row));
    const directoryName = plugin === undefined ? "" : syncedPluginDirectoryName(plugin.name);
    if (!plugin || !directoryName || directoryName.startsWith(".")) continue;
    const generation = plugin.generation;
    const pluginPath = path.join(
      bucketPath,
      generation !== undefined && Number.isInteger(generation) && generation >= 2
        ? `${directoryName}~g${generation}`
        : directoryName,
    );
    const manifest = yield* readPluginManifest(pluginPath);
    const prefix = manifest?.name ?? directoryName;
    // An installed plugin of the same name, then the first synced row, holds the namespace.
    const key = pluginNameKey(prefix);
    if (claimedPluginNames.has(key) || disabledSyncedPlugins.has(key)) continue;
    claimedPluginNames.add(key);
    roots.push(...(yield* pluginSkillRoots(pluginPath, "user", prefix, manifest)));
  }
  return roots;
});

const SYNCED_SKILL_PREFIX = "anthropic-skills";

const discoverSyncedSkillRoot = Effect.fn("discoverSyncedSkillRoot")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bucket = yield* resolveSyncedPluginBucket(config, configDirPath, environment);
  if (bucket === undefined) return [];
  const syncedPath = path.join(configDirPath, "skills", "synced");
  const hasBucketMarker = yield* fileSystem
    .exists(path.join(syncedPath, `.bucket-${bucket}`))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasBucketMarker) return [];
  return [
    {
      directory: path.join(syncedPath, bucket),
      scope: "user" as const,
      prefix: SYNCED_SKILL_PREFIX,
      synced: true,
    },
  ];
});

const resolveClaudeConfigDirPath = Effect.fn("resolveClaudeConfigDirPath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Match the spawned CLI: preserve a literal ~ and resolve relative config against workspace cwd.
  const environmentConfigDir = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (environmentConfigDir.length > 0) {
    return cwd ? path.resolve(cwd, environmentConfigDir) : path.resolve(environmentConfigDir);
  }
  return path.join(home, ".claude");
});

const SettingsEnv = Schema.Struct({
  ANTHROPIC_BASE_URL: Schema.optional(Schema.String),
  CLAUDE_CODE_ENTRYPOINT: Schema.optional(Schema.String),
  CLAUDE_CODE_PLUGIN_DIRS: Schema.optional(Schema.String),
  // Values that are not strings must not fail the decode and drop ANTHROPIC_BASE_URL with them.
  CLAUDE_CODE_OAUTH_TOKEN: Schema.optional(Schema.Unknown),
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: Schema.optional(Schema.Unknown),
  CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: Schema.optional(Schema.Unknown),
});
const decodeSettingsEnv = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Struct({ env: Schema.optional(SettingsEnv) })),
);

const decodeLaunchArgSettingsEnv = Schema.decodeUnknownOption(SettingsEnv);

/**
 * The `env` values T3 Code reads from Claude's user and managed settings; later files win.
 * `launchArgEnv` is the `env` of `--settings`, which ranks between them.
 */
export const readClaudeSettingsEnv = Effect.fn("readClaudeSettingsEnv")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
  launchArgEnv?: unknown,
): Effect.fn.Return<typeof SettingsEnv.Type, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  const managedPaths = claudeManagedSettingsPaths(path, platform, environment);
  const settingsEnv: typeof SettingsEnv.Type = {};
  for (const settingsPath of [
    ...(claudeSettingSources(config.launchArgs).includes("user")
      ? [path.join(configDirPath, "settings.json")]
      : []),
    "--settings",
    ...managedPaths,
  ]) {
    if (settingsPath === "--settings") {
      Object.assign(settingsEnv, Option.getOrUndefined(decodeLaunchArgSettingsEnv(launchArgEnv)));
      continue;
    }
    const contents = yield* fileSystem
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (contents === undefined) continue;
    const parsed = yield* decodeSettingsEnv(contents).pipe(Effect.orElseSucceed(() => undefined));
    Object.assign(settingsEnv, parsed?.env);
  }
  return settingsEnv;
});

const decodeSettingsRecord = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Claude's user settings file as written; undefined when it is missing or not a JSON object. */
export const readClaudeUserSettings = Effect.fn("readClaudeUserSettings")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Record<string, unknown> | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  return yield* fileSystem.readFileString(path.join(configDirPath, "settings.json")).pipe(
    Effect.flatMap(decodeSettingsRecord),
    Effect.orElseSucceed(() => undefined),
  );
});

/** The host of an `ANTHROPIC_BASE_URL` that is not Anthropic's own API. */
export function customClaudeApiEndpointHost(baseUrl: string | undefined): string | undefined {
  const endpoint = URL.parse(baseUrl?.trim() ?? "");
  return endpoint !== null &&
    (endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
    endpoint.hostname !== "" &&
    endpoint.hostname !== "api.anthropic.com"
    ? endpoint.hostname
    : undefined;
}

// Claude's --add-dir is repeatable and variadic; parseCliArgs keeps only one value.
export function claudeLaunchArgDirectories(launchArgs?: string): ReadonlyArray<string> {
  const directories: string[] = [];
  let collecting = false;
  for (const token of tokenizeCliArgs(launchArgs)) {
    if (token === "--") break;
    if (token === "--add-dir") {
      collecting = true;
    } else if (token.startsWith("--add-dir=")) {
      directories.push(token.slice("--add-dir=".length));
      collecting = false;
    } else if (token.startsWith("-")) {
      collecting = false;
    } else if (collecting) {
      directories.push(token);
    }
  }
  return directories;
}

// The Claude CLI takes the next token as this flag's value even when it starts with `--`.
export const claudeLaunchArgParseOptions = { valueFlags: ["append-system-prompt"] };

// Omitted loads every file source. An explicit empty list leaves only flags and managed settings.
export function claudeSettingSources(launchArgs = "") {
  const selected = parseCliArgs(launchArgs, claudeLaunchArgParseOptions)
    .flags["setting-sources"]?.split(",")
    .map((source) => source.trim());
  return (["user", "project", "local"] as const).filter(
    (source) => selected === undefined || selected.includes(source),
  );
}

export class ClaudeSettingsLaunchArgError extends Schema.TaggedError<ClaudeSettingsLaunchArgError>()(
  "ClaudeSettingsLaunchArgError",
  {
    path: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --settings launch argument${this.path === undefined ? "" : ` at ${this.path}`} as a JSON object. Fix it in the Claude launch arguments, then send the message again.`;
  }
}

const decodeClaudeLaunchArgSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/** A relative settings path belongs to the checkout, never to an instance-wide probe. */
export const claudeLaunchArgSettingsScope = Effect.fn("claudeLaunchArgSettingsScope")(function* (
  config: Pick<ClaudeSettings, "launchArgs">,
) {
  const path = yield* Path.Path;
  const value =
    parseCliArgs(config.launchArgs, claudeLaunchArgParseOptions).flags.settings?.trim() ?? "";
  if (!value) return undefined;
  return value.startsWith("{") ||
    path.isAbsolute(expandHomePath(value, yield* HostProcess.HomeDirectory))
    ? ("instance" as const)
    : ("workspace" as const);
});

/**
 * Reads the --settings launch argument: a value starting with a brace is inline
 * JSON, anything else is a file path that expands a leading ~ and is otherwise
 * relative to the thread's cwd (the project or its worktree).
 * makeClaudeQueryOptions merges the result beneath T3's own settings.
 */
export const readClaudeLaunchArgSettings = Effect.fn("ClaudeAdapter.readLaunchArgSettings")(
  function* (input: {
    readonly settings: Pick<ClaudeSettings, "launchArgs"> | undefined;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    if (input.settings === undefined) return undefined;
    const value = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags
      .settings;
    if (value === undefined) return undefined;
    const trimmed = value?.trim() ?? "";
    if (trimmed.length === 0) return yield* new ClaudeSettingsLaunchArgError({});
    // The CLI also wants a closing brace, but then malformed JSON, secrets included, would
    // become the file path in the error message.
    if (trimmed.startsWith("{")) {
      return (yield* decodeClaudeLaunchArgSettings(trimmed).pipe(
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ cause })),
      )) as ClaudeSdkSettings;
    }
    const filePath = input.path.resolve(
      input.cwd ?? ".",
      expandHomePath(trimmed, yield* HostProcess.HomeDirectory),
    );
    return (yield* input.fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeLaunchArgSettings),
      Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
    )) as ClaudeSdkSettings;
  },
);

// Claude's --plugin-dir is repeatable; parseCliArgs keeps only the last one.
export function claudeLaunchArgPluginDirectories(launchArgs?: string): ReadonlyArray<string> {
  const tokens = tokenizeCliArgs(launchArgs);
  const directories: string[] = [];
  for (let index = 0; index < tokens.length && tokens[index] !== "--"; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--") || token.includes("=")) {
      if (token.startsWith("--plugin-dir=")) directories.push(token.slice("--plugin-dir=".length));
      continue;
    }
    const next = tokens[index + 1];
    const takesNext =
      next !== undefined &&
      (!next.startsWith("--") || claudeLaunchArgParseOptions.valueFlags.includes(token.slice(2)));
    if (!takesNext) continue;
    if (token === "--plugin-dir") directories.push(next);
    index++;
  }
  return directories;
}

interface ClaudeSkill extends ServerProviderSkill {
  /** Claude keeps the hooks this skill brings until its process ends. */
  readonly addsSessionHooks?: true;
}

/**
 * Claude reads project skills from cwd up to the Git root, or the filesystem root outside Git,
 * nearest first. It never reads the home directory as a project, even when home is the Git root.
 */
const projectSkillDirectories = Effect.fn("projectSkillDirectories")(function* (
  workspace: string,
  repositoryRoot: string | undefined,
) {
  const path = yield* Path.Path;
  const home = path.resolve(yield* HostProcess.HomeDirectory);
  const directories: Array<string> = [];
  for (let current = workspace; current !== home; current = path.dirname(current)) {
    directories.push(path.join(current, ".claude", "skills"));
    if (current === repositoryRoot || current === path.dirname(current)) break;
  }
  return directories;
});

/** First name wins: managed skills, then user skills, then project skills. */
export const discoverClaudeSkills = Effect.fn("discoverClaudeSkills")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlyArray<ClaudeSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = environment ?? process.env;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, env, cwd);
  // The CLI's process.cwd() resolves symlinks, so it walks up from the physical directory.
  const workspace = cwd
    ? yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)))
    : undefined;
  const repositoryRoot = workspace === undefined ? undefined : yield* findRepositoryRoot(workspace);
  const {
    skillOverrides,
    enabledPlugins,
    managedPluginNames,
    syncedPluginsHidden,
    syncedSkillsHidden,
    skillsDirPluginsBlocked,
  } = yield* readSkillSettings(configDirPath, cwd, env, config.launchArgs ?? "", repositoryRoot);
  const managedDirectory = claudeManagedDirectory(path, yield* HostProcess.Platform, env);
  // Most installs have no synced folder; skip reading `.claude.json` for them.
  const hasSyncedPlugins =
    !syncedPluginsHidden &&
    (yield* fileSystem
      .exists(path.join(configDirPath, "plugins", "synced"))
      .pipe(Effect.orElseSucceed(() => false)));
  const syncedBucket = hasSyncedPlugins
    ? yield* resolveSyncedPluginBucket(config, configDirPath, env)
    : undefined;
  // Claude applies its settings `env` over the inherited environment.
  const inlinePluginDirectories =
    (yield* readClaudeSettingsEnv(config, cwd, env)).CLAUDE_CODE_PLUGIN_DIRS ??
    env.CLAUDE_CODE_PLUGIN_DIRS;
  const inlinePlugins = yield* discoverInlinePluginSkillRoots(
    claudeLaunchArgPluginDirectories(config.launchArgs),
    inlinePluginDirectories,
    cwd,
    enabledPlugins,
    managedPluginNames,
  );

  const roots: ReadonlyArray<ClaudeSkillRoot> = [
    ...(managedDirectory
      ? [{ directory: path.join(managedDirectory, ".claude", "skills"), scope: "user" as const }]
      : []),
    { directory: path.join(configDirPath, "skills"), scope: "user" },
    ...(workspace === undefined
      ? []
      : yield* projectSkillDirectories(workspace, repositoryRoot)
    ).map((directory) => ({ directory, scope: "project" as const })),
    ...claudeLaunchArgDirectories(config.launchArgs)
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => ({
        directory: path.join(path.resolve(cwd ?? ".", directory), ".claude", "skills"),
        scope: "project" as const,
      })),
    // Ahead of plugins: Claude Code reserves `anthropic-skills:` names for synced skills.
    ...(syncedSkillsHidden ? [] : yield* discoverSyncedSkillRoot(config, configDirPath, env)),
    ...inlinePlugins.roots,
    ...(yield* discoverPluginSkillRoots(
      configDirPath,
      cwd,
      enabledPlugins,
      inlinePlugins.names,
      managedPluginNames,
      skillsDirPluginsBlocked,
      syncedBucket,
      env,
    )),
  ];

  const listings = yield* Effect.forEach(
    roots,
    Effect.fnUntraced(function* (root) {
      const singleSkill =
        root.prefix !== undefined &&
        (yield* fileSystem
          .exists(path.join(root.directory, "SKILL.md"))
          .pipe(Effect.orElseSucceed(() => false)));
      const entries = singleSkill
        ? [path.basename(root.directory)]
        : yield* fileSystem.readDirectoryEntries(root.directory).pipe(
            Effect.map(directoryCandidateNames),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          );
      return [...entries].sort().map((entry) => ({
        root,
        singleSkill,
        entry,
        skillPath: singleSkill
          ? path.join(root.directory, "SKILL.md")
          : path.join(root.directory, entry, "SKILL.md"),
      }));
    }),
    { concurrency: DISCOVERY_CONCURRENCY },
  );
  const files = yield* Effect.forEach(
    listings.flat(),
    (file) =>
      readDiscoveryFile(file.skillPath).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.map((contents) => ({ ...file, contents })),
      ),
    { concurrency: DISCOVERY_CONCURRENCY },
  );

  const skillsByName = new Map<string, ClaudeSkill>();
  for (const { root, singleSkill, entry, skillPath, contents } of files) {
    if (contents === undefined) {
      continue;
    }

    const frontmatterMatch = FRONTMATTER_PATTERN.exec(contents);
    const frontmatter: SkillFrontmatter = frontmatterMatch
      ? parseSkillFrontmatter(
          frontmatterMatch[1] ?? "",
          (yield* Effect.promise(() => import("yaml"))).parse,
        )
      : { kind: "missing" };
    if (frontmatter.kind === "malformed") {
      continue;
    }

    const directoryName = entry.trim();
    if (!directoryName) continue;
    let name = directoryName;
    if (!root.prefix) {
      // Claude Code refuses local skills that claim the synced namespace by folder or name.
      const names = [directoryName, frontmatter.kind === "parsed" ? frontmatter.name : undefined];
      const reserved = (n?: string) =>
        n?.toLowerCase() === SYNCED_SKILL_PREFIX ||
        n?.toLowerCase().startsWith(`${SYNCED_SKILL_PREFIX}:`);
      if (names.some(reserved)) continue;
    } else {
      // Native folder skills use their folder; only a single SKILL.md uses its name field.
      const declaredName = singleSkill && frontmatter.kind === "parsed" ? frontmatter.name : "";
      const unprefixedName = declaredName?.startsWith(`${root.prefix}:`)
        ? declaredName.slice(root.prefix.length + 1)
        : declaredName;
      name = `${root.prefix}:${root.synced ? entry : (unprefixedName || entry).replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      // Advertise only exact native names the shared composer grammar can invoke.
      const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
      if (mention?.[2] !== name) continue;
    }

    if (skillsByName.has(name)) {
      continue;
    }

    // Plugin skills ignore skillOverrides; synced skills honor their prefixed or bare name.
    const override = !root.prefix
      ? skillOverrides.get(name)
      : root.synced
        ? (skillOverrides.get(name) ?? skillOverrides.get(directoryName))
        : undefined;
    const userInvocationOnly =
      (frontmatter.kind === "parsed" && frontmatter.userInvocationOnly === true) ||
      override?.userInvocationOnly === true;
    skillsByName.set(name, {
      name,
      path: skillPath,
      enabled: override?.enabled ?? true,
      scope: root.scope,
      ...(frontmatter.kind === "parsed" && frontmatter.description
        ? { description: frontmatter.description }
        : {}),
      ...(userInvocationOnly ? { userInvocationOnly: true } : {}),
      ...(frontmatter.kind === "parsed" && frontmatter.userInvocable === false
        ? { userInvocable: false }
        : {}),
      ...(frontmatter.kind === "parsed" && frontmatter.addsSessionHooks
        ? { addsSessionHooks: true }
        : {}),
    });
  }

  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});
