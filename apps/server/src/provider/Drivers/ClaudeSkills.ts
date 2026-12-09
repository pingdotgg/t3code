import type { ClaudeSettings, ServerProviderSkill } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { parse as parseYamlDocument } from "yaml";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import { claudeAccountConfigPath, readClaudeOauthAccount } from "../claudeResetCredits.ts";
import { parseGitfileTarget } from "../../project/worktreeContainer.ts";

type ClaudeSkillScope = "user" | "project";

type ClaudeSkillRoot = {
  readonly directory: string;
  readonly scope: ClaudeSkillScope;
  readonly prefix?: string;
  readonly synced?: boolean;
};

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SKILL_CACHE_SETTLE_MS = 50;
const MAX_SKILL_DISCOVERY_CACHE_ENTRIES = 64;
const MAX_SKILL_FRONTMATTER_CACHE_ENTRIES = 512;

interface PathStatSnapshot {
  readonly exists: boolean;
  readonly type?: string | undefined;
  readonly mtimeMs?: number | undefined;
  readonly size?: FileSystem.File.Info["size"] | undefined;
  readonly ino?: number | bigint | undefined;
}

interface SkillDiscoveryCacheEntry {
  readonly watchedPaths: ReadonlyArray<readonly [string, PathStatSnapshot]>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

interface SkillFrontmatterCacheEntry {
  readonly stat: PathStatSnapshot;
  readonly frontmatter: SkillFrontmatter;
}

interface FileSystemSkillCaches {
  readonly discovery: Map<string, SkillDiscoveryCacheEntry>;
  readonly frontmatter: Map<string, SkillFrontmatterCacheEntry>;
}

const skillCachesByFileSystem = new WeakMap<FileSystem.FileSystem, FileSystemSkillCaches>();

function getSkillCaches(fileSystem: FileSystem.FileSystem): FileSystemSkillCaches {
  let caches = skillCachesByFileSystem.get(fileSystem);
  if (caches === undefined) {
    caches = {
      discovery: new Map(),
      frontmatter: new Map(),
    };
    skillCachesByFileSystem.set(fileSystem, caches);
  }
  return caches;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function toPathStatSnapshot(info: FileSystem.File.Info | null): PathStatSnapshot {
  if (info === null) return { exists: false };
  return {
    exists: true,
    type: info.type,
    mtimeMs: Option.getOrUndefined(info.mtime)?.getTime(),
    size: info.size,
    ino: Option.getOrUndefined(info.ino),
  };
}

function statSnapshotsMatch(left: PathStatSnapshot, right: PathStatSnapshot): boolean {
  return (
    left.exists === right.exists &&
    left.type === right.type &&
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size &&
    left.ino === right.ino
  );
}

function isPathStatSettled(snapshot: PathStatSnapshot, nowMs: number): boolean {
  if (!snapshot.exists) return true;
  return snapshot.mtimeMs !== undefined && nowMs - snapshot.mtimeMs >= SKILL_CACHE_SETTLE_MS;
}

function readPathStatSnapshot(
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
): Effect.Effect<PathStatSnapshot> {
  return fileSystem.stat(targetPath).pipe(
    Effect.map((info) => toPathStatSnapshot(info)),
    Effect.orElseSucceed((): PathStatSnapshot => ({ exists: false })),
  );
}

interface SkillDiscoveryWatchContext {
  readonly watchedPaths: Set<string>;
  readonly mustExistPaths: Set<string>;
  readonly observedPreStats: Map<string, PathStatSnapshot>;
  readonly canUseSettledCache: boolean;
}

const watchPathPreStat = (
  fileSystem: FileSystem.FileSystem,
  watch: SkillDiscoveryWatchContext | undefined,
  targetPath: string,
): Effect.Effect<void> => {
  if (watch === undefined) return Effect.void;
  watch.watchedPaths.add(targetPath);
  if (!watch.canUseSettledCache || watch.observedPreStats.has(targetPath)) {
    return Effect.void;
  }
  return readPathStatSnapshot(fileSystem, targetPath).pipe(
    Effect.tap((snapshot) =>
      Effect.sync(() => {
        if (!watch.observedPreStats.has(targetPath)) {
          watch.observedPreStats.set(targetPath, snapshot);
        }
      }),
    ),
    Effect.asVoid,
  );
};

const readWatchedFileString = (
  fileSystem: FileSystem.FileSystem,
  watch: SkillDiscoveryWatchContext | undefined,
  targetPath: string,
): Effect.Effect<string | undefined> =>
  watchPathPreStat(fileSystem, watch, targetPath).pipe(
    Effect.andThen(
      fileSystem.readFileString(targetPath).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            watch?.mustExistPaths.add(targetPath);
          }),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
    ),
  );

const watchedPathExists = (
  fileSystem: FileSystem.FileSystem,
  watch: SkillDiscoveryWatchContext | undefined,
  targetPath: string,
): Effect.Effect<boolean> =>
  watchPathPreStat(fileSystem, watch, targetPath).pipe(
    Effect.andThen(
      fileSystem.exists(targetPath).pipe(
        Effect.tap((exists) =>
          Effect.sync(() => {
            if (exists) watch?.mustExistPaths.add(targetPath);
          }),
        ),
        Effect.orElseSucceed(() => false),
      ),
    ),
  );

type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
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

function parseSkillFrontmatter(contents: string): SkillFrontmatter {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) {
    return { kind: "missing" };
  }

  const frontmatter = match[1] ?? "";
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    // Repair Claude's accepted ': ' scalars without disturbing comments or YAML structure.
    const repaired = frontmatter.replace(
      /^([\w-]+:[ \t]*)([^\r\n]*)/gm,
      (line, prefix: string, value: string) => {
        const scalar = value.split(/[ \t]+#/)[0] ?? "";
        if (!/:[ \t]/.test(scalar) || /^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(scalar)) {
          return line;
        }
        return `${prefix}${JSON.stringify(scalar)}${value.slice(scalar.length)}`;
      },
    );
    try {
      parsed = parseYamlDocument(repaired);
    } catch {
      return { kind: "malformed" };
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

function claudeManagedSettingsPaths(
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

/** Claude Code settings files, lowest precedence first. */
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
  const gitFile = yield* fileSystem
    .readFileString(path.join(root, ".git"))
    .pipe(Effect.orElseSucceed(() => ""));
  const gitFileTarget = parseGitfileTarget(gitFile);
  if (gitFileTarget === undefined) return root;
  const gitDirectory = path.resolve(root, gitFileTarget);
  const commonFile = yield* fileSystem
    .readFileString(path.join(gitDirectory, "commondir"))
    .pipe(Effect.orElseSucceed(() => ""));
  const worktreeFile = yield* fileSystem
    .readFileString(path.join(gitDirectory, "gitdir"))
    .pipe(Effect.orElseSucceed(() => ""));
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

// Lenient because these settings files are hand-edited and Claude Code itself
// tolerates comments and trailing commas in them.
const SkillSettings = fromLenientJson(
  Schema.Struct({
    skillOverrides: Schema.optional(Schema.Record(Schema.String, SkillOverrideValue)),
    enabledPlugins: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    syncClaudeAiPlugins: Schema.optional(Schema.Unknown),
    syncClaudeAiSkills: Schema.optional(Schema.Unknown),
  }),
);
const decodeSkillSettings = Schema.decodeUnknownEffect(SkillSettings);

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
  watch?: SkillDiscoveryWatchContext,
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
  const repositoryRoot = cwd === undefined ? undefined : yield* findRepositoryRoot(cwd);
  if (repositoryRoot !== undefined) {
    yield* watchPathPreStat(fileSystem, watch, path.join(repositoryRoot, ".git"));
  }
  const projectSettingsPath =
    cwd === undefined ? undefined : path.join(cwd, ".claude", "settings.json");

  const settingsPaths = claudeSettingsPaths(
    path,
    configDirPath,
    cwd,
    platform,
    environment,
    repositoryRoot,
  );
  const rawSettings = yield* Effect.forEach(
    settingsPaths,
    (settingsPath) =>
      readWatchedFileString(fileSystem, watch, settingsPath).pipe(
        Effect.map((contents) => ({ settingsPath, contents })),
      ),
    { concurrency: "unbounded" },
  );

  for (const { settingsPath, contents } of rawSettings) {
    if (contents === undefined) {
      continue;
    }

    const parsed = yield* decodeSkillSettings(contents).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("claude settings file is unreadable; ignoring skill settings", {
          path: settingsPath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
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

  // Reuse already-read user and managed settings files for settings.env resolution.
  const envContentsByPath = new Map<string, string>();
  const userSettingsPath = path.join(configDirPath, "settings.json");
  for (const { settingsPath, contents } of rawSettings) {
    if (
      contents !== undefined &&
      (settingsPath === userSettingsPath || managedPaths.has(settingsPath))
    ) {
      envContentsByPath.set(settingsPath, contents);
    }
  }

  return {
    skillOverrides: overridesByName,
    enabledPlugins,
    managedPluginNames,
    syncedPluginsHidden,
    syncedSkillsHidden,
    envContentsByPath,
  };
});

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodeInstalledPlugins = Schema.decodeEffect(InstalledPlugins);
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
const decodePluginManifest = Schema.decodeEffect(PluginManifest);
const KnownMarketplaces = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeKnownMarketplaces = Schema.decodeEffect(KnownMarketplaces);
const decodeKnownMarketplace = Schema.decodeUnknownOption(
  Schema.Struct({ installLocation: Schema.NonEmptyString }),
);
const MarketplaceManifest = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeMarketplaceManifest = Schema.decodeEffect(MarketplaceManifest);
const decodeMarketplaceEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    source: Schema.Unknown,
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  }),
);

const SyncedPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeSyncedPlugins = Schema.decodeEffect(SyncedPlugins);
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

const readPluginManifest = Effect.fn("readPluginManifest")(function* (
  pluginPath: string,
  watch?: SkillDiscoveryWatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(pluginPath, ".claude-plugin", "plugin.json");
  const contents = yield* readWatchedFileString(fileSystem, watch, manifestPath);
  if (contents === undefined) return undefined;
  return yield* decodePluginManifest(contents).pipe(Effect.orElseSucceed(() => undefined));
});

/** Declared skill folders that exist inside the install, through symlinks too, as the native loader requires. */
const containedSkillDirectories = Effect.fn("containedSkillDirectories")(function* (
  installPath: string,
  declared: ReadonlyArray<string>,
  watch?: SkillDiscoveryWatchContext,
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
    yield* watchPathPreStat(fileSystem, watch, directory);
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
  watch?: SkillDiscoveryWatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultDirectory = path.join(installPath, "skills");
  // A root-sourced marketplace entry's skills list replaces the plugin's skills; `./` means skills/.
  const entryDirectories =
    entrySkills === undefined
      ? []
      : yield* containedSkillDirectories(installPath, entrySkills, watch);
  if (entryDirectories.length > 0) {
    return entryDirectories.map((directory) => ({
      directory: directory === installPath ? defaultDirectory : directory,
      scope,
      prefix,
    }));
  }
  const roots: Array<ClaudeSkillRoot> = [];
  const hasDefaultDirectory = yield* watchedPathExists(fileSystem, watch, defaultDirectory);
  if (hasDefaultDirectory) roots.push({ directory: defaultDirectory, scope, prefix });
  const declared = manifest?.skills;
  if (declared === undefined && !hasDefaultDirectory) {
    const hasRootSkill = yield* watchedPathExists(
      fileSystem,
      watch,
      path.join(installPath, "SKILL.md"),
    );
    if (hasRootSkill) roots.push({ directory: installPath, scope, prefix });
  }
  const declaredDirectories = yield* containedSkillDirectories(
    installPath,
    typeof declared === "string" ? [declared] : (declared ?? []),
    watch,
  );
  for (const directory of declaredDirectories) roots.push({ directory, scope, prefix });
  return roots;
});

/** The `<org>_<account>` folder Claude syncs the signed-in account's claude.ai plugins into. */
const resolveSyncedPluginBucket = Effect.fn("resolveSyncedPluginBucket")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
  watch?: SkillDiscoveryWatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const accountConfigPath = yield* claudeAccountConfigPath(
    config.homePath.trim() || environment.CLAUDE_CONFIG_DIR?.trim() ? configDirPath : undefined,
  );
  yield* watchPathPreStat(fileSystem, watch, accountConfigPath);
  const account = yield* readClaudeOauthAccount(accountConfigPath);
  if (account !== undefined) {
    watch?.mustExistPaths.add(accountConfigPath);
  }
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
  watch?: SkillDiscoveryWatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const component of [path.join(".claude-plugin", "plugin.json"), "skills", "SKILL.md"]) {
    if (yield* watchedPathExists(fileSystem, watch, path.join(directory, component))) {
      return [directory];
    }
  }
  yield* watchPathPreStat(fileSystem, watch, directory);
  const children = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  if (children.length > 0) {
    watch?.mustExistPaths.add(directory);
  }
  return yield* Effect.filter(
    [...children].sort().map((child) => path.join(directory, child)),
    (child) =>
      watchedPathExists(fileSystem, watch, path.join(child, ".claude-plugin", "plugin.json")),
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
  watch?: SkillDiscoveryWatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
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
    yield* watchPathPreStat(fileSystem, watch, directory);
    for (const installPath of yield* expandInlinePluginDirectory(directory, watch)) {
      if (seen.has(installPath)) continue;
      seen.add(installPath);
      yield* watchPathPreStat(fileSystem, watch, installPath);
      const manifest = yield* readPluginManifest(installPath, watch);
      const prefix = manifest?.name ?? path.basename(installPath);
      // A `<name>@inline` setting wins; otherwise the manifest's `defaultEnabled` decides.
      const setting = enabledPlugins.get(`${prefix}@inline`);
      if (setting === false || (setting === undefined && manifest?.defaultEnabled === false)) {
        continue;
      }
      // Managed enabledPlugins entries, true or false, lock the name against inline copies.
      if (managedPluginNames.has(pluginNameKey(prefix))) continue;
      names.add(pluginNameKey(prefix));
      roots.push(
        ...(yield* pluginSkillRoots(installPath, "user", prefix, manifest, undefined, watch)),
      );
    }
  }
  return { roots, names };
});

const discoverPluginSkillRoots = Effect.fn("discoverPluginSkillRoots")(function* (
  configDirPath: string,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  inlinePluginNames: ReadonlySet<string>,
  syncedBucket: string | undefined,
  environment: NodeJS.ProcessEnv,
  watch?: SkillDiscoveryWatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const pluginDirectory = environment.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  const pluginsPath = pluginDirectory
    ? path.resolve(cwd ?? ".", expandHomePath(pluginDirectory, home))
    : path.join(configDirPath, "plugins");
  const installedPluginsPath = path.join(pluginsPath, "installed_plugins.json");
  const knownMarketplacesPath = path.join(pluginsPath, "known_marketplaces.json");
  yield* watchPathPreStat(fileSystem, watch, pluginsPath);
  const [installed, knownMarketplaces, workspace] = yield* Effect.all(
    [
      readWatchedFileString(fileSystem, watch, installedPluginsPath).pipe(
        Effect.flatMap((contents) =>
          contents === undefined ? Effect.undefined : decodeInstalledPlugins(contents),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
      readWatchedFileString(fileSystem, watch, knownMarketplacesPath).pipe(
        Effect.flatMap((contents) =>
          contents === undefined
            ? Effect.succeed({} as Record<string, unknown>)
            : decodeKnownMarketplaces(contents),
        ),
        Effect.orElseSucceed((): Record<string, unknown> => ({})),
      ),
      // The CLI's process.cwd() resolves symlinks; registry projectPath values remain lexical.
      cwd === undefined
        ? Effect.undefined
        : fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd))),
    ],
    { concurrency: "unbounded" },
  );
  const roots: Array<ClaudeSkillRoot> = [];
  // An enabled inline plugin replaces installed and synced plugins of the same name.
  const claimedPluginNames = new Set(inlinePluginNames);
  // Install records repeat project paths, often hundreds of times per discovery.
  const projectRepositoryRoots = new Map<string, string | undefined>();
  const repositoryRoot =
    workspace === undefined ? undefined : yield* findPluginRepositoryRoot(workspace);
  const marketplaceEntries = new Map<string, ReadonlyArray<unknown>>();
  // Claude applies an entry's skills list only when the entry's source is the marketplace root.
  const readRootEntrySkills = Effect.fnUntraced(function* (marketplace: string, plugin: string) {
    if (!marketplaceEntries.has(marketplace)) {
      const location = Option.getOrUndefined(
        decodeKnownMarketplace(knownMarketplaces[marketplace]),
      )?.installLocation;
      const marketplaceManifestPath =
        location === undefined
          ? undefined
          : path.join(location, ".claude-plugin", "marketplace.json");
      const manifest =
        marketplaceManifestPath === undefined
          ? undefined
          : yield* readWatchedFileString(fileSystem, watch, marketplaceManifestPath).pipe(
              Effect.flatMap((contents) =>
                contents === undefined ? Effect.undefined : decodeMarketplaceManifest(contents),
              ),
              Effect.orElseSucceed(() => undefined),
            );
      marketplaceEntries.set(marketplace, manifest?.plugins ?? []);
    }
    const entry = (marketplaceEntries.get(marketplace) ?? [])
      .flatMap((candidate) => Option.toArray(decodeMarketplaceEntry(candidate)))
      .find((candidate) => candidate.name === plugin);
    if (
      entry?.skills === undefined ||
      typeof entry.source !== "string" ||
      !entry.source.split(/[\\/]/).every((segment) => segment === "" || segment === ".")
    ) {
      return undefined;
    }
    return typeof entry.skills === "string" ? [entry.skills] : entry.skills;
  });

  for (const [key, entries] of Object.entries(installed?.plugins ?? {}).sort()) {
    if (enabledPlugins.get(key) !== true) continue;
    const applicable = yield* Effect.filter(
      entries.flatMap((entry) => Option.toArray(decodeInstalledPlugin(entry))),
      (record) =>
        Effect.gen(function* () {
          if (record.scope === "user" || record.scope === "managed") return true;
          if (record.projectPath === undefined || workspace === undefined) return false;
          const projectPath = path.resolve(record.projectPath);
          if (projectPath === workspace) return true;
          if (repositoryRoot === undefined) return false;
          if (!projectRepositoryRoots.has(projectPath)) {
            projectRepositoryRoots.set(projectPath, yield* findPluginRepositoryRoot(projectPath));
          }
          return projectRepositoryRoots.get(projectPath) === repositoryRoot;
        }),
    );
    // The native loader keeps registry order, preferring the first install that exists.
    const existing = yield* Effect.findFirst(applicable, (record) =>
      watchedPathExists(fileSystem, watch, path.resolve(cwd ?? ".", record.installPath)),
    );
    const install = Option.getOrElse(existing, () => applicable[0]);
    if (!install) continue;
    const scope = install.scope === "user" || install.scope === "managed" ? "user" : "project";
    const installPath = path.resolve(cwd ?? ".", install.installPath);
    yield* watchPathPreStat(fileSystem, watch, installPath);
    const manifest = yield* readPluginManifest(installPath, watch);
    const prefix = manifest?.name ?? key.split("@")[0];
    if (!prefix || inlinePluginNames.has(pluginNameKey(prefix))) continue;
    // A registry record whose install is gone loads nothing and claims no namespace.
    if (Option.isSome(existing)) claimedPluginNames.add(pluginNameKey(prefix));
    const separator = key.lastIndexOf("@");
    const entrySkills =
      separator > 0
        ? yield* readRootEntrySkills(key.slice(separator + 1), key.slice(0, separator))
        : undefined;
    roots.push(
      ...(yield* pluginSkillRoots(installPath, scope, prefix, manifest, entrySkills, watch)),
    );
  }
  if (syncedBucket === undefined) return roots;

  const syncedPath = path.join(configDirPath, "plugins", "synced");
  const bucketPath = path.join(syncedPath, syncedBucket);
  const bucketMarkerPath = path.join(syncedPath, `.bucket-${syncedBucket}`);
  const syncedManifestPath = path.join(bucketPath, "manifest.json");
  yield* watchPathPreStat(fileSystem, watch, syncedPath);
  yield* watchPathPreStat(fileSystem, watch, bucketPath);
  const disabledSyncedPlugins = new Set(
    [...enabledPlugins].flatMap(([pluginKey, enabled]) =>
      !enabled && pluginKey.endsWith("@synced") ? [pluginNameKey(pluginKey.slice(0, -7))] : [],
    ),
  );
  const hasBucketMarker = yield* watchedPathExists(fileSystem, watch, bucketMarkerPath);
  if (!hasBucketMarker) return roots;
  const synced = yield* readWatchedFileString(fileSystem, watch, syncedManifestPath).pipe(
    Effect.flatMap((contents) =>
      contents === undefined ? Effect.undefined : decodeSyncedPlugins(contents),
    ),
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
    yield* watchPathPreStat(fileSystem, watch, pluginPath);
    const manifest = yield* readPluginManifest(pluginPath, watch);
    const prefix = manifest?.name ?? directoryName;
    // An installed plugin of the same name, then the first synced row, holds the namespace.
    const key = pluginNameKey(prefix);
    if (claimedPluginNames.has(key) || disabledSyncedPlugins.has(key)) continue;
    claimedPluginNames.add(key);
    roots.push(
      ...(yield* pluginSkillRoots(pluginPath, "user", prefix, manifest, undefined, watch)),
    );
  }
  return roots;
});

const SYNCED_SKILL_PREFIX = "anthropic-skills";

const discoverSyncedSkillRoot = Effect.fn("discoverSyncedSkillRoot")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
  watch?: SkillDiscoveryWatchContext,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const syncedPath = path.join(configDirPath, "skills", "synced");
  yield* watchPathPreStat(fileSystem, watch, syncedPath);
  const bucket = yield* resolveSyncedPluginBucket(config, configDirPath, environment, watch);
  if (bucket === undefined) return [];
  const bucketMarkerPath = path.join(syncedPath, `.bucket-${bucket}`);
  const hasBucketMarker = yield* watchedPathExists(fileSystem, watch, bucketMarkerPath);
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
  // Unquoted JSON values must not fail the decode and drop ANTHROPIC_BASE_URL with them.
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: Schema.optional(Schema.Unknown),
  CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: Schema.optional(Schema.Unknown),
});
const decodeSettingsEnv = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Struct({ env: Schema.optional(SettingsEnv) })),
);

/** The `env` values T3 Code reads from Claude's user and managed settings; later files win. */
export const readClaudeSettingsEnv = Effect.fn("readClaudeSettingsEnv")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<typeof SettingsEnv.Type, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  const settingsEnv: typeof SettingsEnv.Type = {};
  for (const settingsPath of claudeSettingsPaths(
    path,
    configDirPath,
    undefined,
    platform,
    environment,
  )) {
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

/** First name wins: managed skills, then user skills, then project skills. */
export const discoverClaudeSkills = Effect.fn("discoverClaudeSkills")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlyArray<ServerProviderSkill>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const env = environment ?? process.env;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, env, cwd);
  const accountConfigPath = yield* claudeAccountConfigPath(
    config.homePath.trim() || env.CLAUDE_CONFIG_DIR?.trim() ? configDirPath : undefined,
  );
  const nowMs = yield* Clock.currentTimeMillis;
  const caches = getSkillCaches(fileSystem);
  const canUseSettledCache = nowMs >= SKILL_CACHE_SETTLE_MS;
  const cacheKey = [
    platform,
    home,
    configDirPath,
    accountConfigPath,
    cwd ?? "",
    config.launchArgs ?? "",
    env.CLAUDE_CONFIG_DIR ?? "",
    env.CLAUDE_CODE_PLUGIN_CACHE_DIR ?? "",
    env.CLAUDE_CODE_PLUGIN_DIRS ?? "",
    env.CLAUDE_CODE_ORGANIZATION_UUID ?? "",
    env.CLAUDE_CODE_ACCOUNT_UUID ?? "",
    env.CLAUDE_CODE_OAUTH_TOKEN ? "1" : "0",
    platform === "win32" ? (windowsEnvironmentValue(env, "ProgramFiles") ?? "") : "",
    platform === "win32" ? (windowsEnvironmentValue(env, "ProgramData") ?? "") : "",
  ].join("\0");

  if (canUseSettledCache) {
    const cached = caches.discovery.get(cacheKey);
    if (cached !== undefined) {
      const currentStats = yield* Effect.forEach(
        cached.watchedPaths,
        ([watchedPath]) => readPathStatSnapshot(fileSystem, watchedPath),
        { concurrency: "unbounded" },
      );
      const valid = cached.watchedPaths.every(([, expected], index) => {
        const current = currentStats[index]!;
        return statSnapshotsMatch(current, expected) && isPathStatSettled(current, nowMs);
      });
      if (valid) {
        return cached.skills;
      }
      caches.discovery.delete(cacheKey);
    }
  }

  const watchedPaths = new Set<string>();
  const mustExistPaths = new Set<string>();
  const observedPreStats = new Map<string, PathStatSnapshot>();
  const watch: SkillDiscoveryWatchContext = {
    watchedPaths,
    mustExistPaths,
    observedPreStats,
    canUseSettledCache,
  };
  yield* watchPathPreStat(fileSystem, watch, configDirPath);
  if (cwd !== undefined) {
    yield* watchPathPreStat(fileSystem, watch, cwd);
  }

  const {
    skillOverrides,
    enabledPlugins,
    managedPluginNames,
    syncedPluginsHidden,
    syncedSkillsHidden,
    envContentsByPath,
  } = yield* readSkillSettings(configDirPath, cwd, env, watch);
  const managedDirectory = claudeManagedDirectory(path, platform, env);
  const syncedPluginsDir = path.join(configDirPath, "plugins", "synced");
  // Most installs have no synced folder; skip reading `.claude.json` for them.
  const hasSyncedPlugins =
    !syncedPluginsHidden && (yield* watchedPathExists(fileSystem, watch, syncedPluginsDir));
  if (syncedPluginsHidden) {
    yield* watchPathPreStat(fileSystem, watch, syncedPluginsDir);
  }
  const syncedBucket = hasSyncedPlugins
    ? yield* resolveSyncedPluginBucket(config, configDirPath, env, watch)
    : undefined;
  // Claude applies its settings `env` over the inherited environment. Reuse already-read files.
  const settingsEnvPaths = claudeSettingsPaths(path, configDirPath, undefined, platform, env);
  let settingsPluginDirs: string | undefined;
  for (const settingsPath of settingsEnvPaths) {
    const contents = envContentsByPath.get(settingsPath);
    if (contents === undefined) continue;
    const parsed = yield* decodeSettingsEnv(contents).pipe(Effect.orElseSucceed(() => undefined));
    if (parsed?.env?.CLAUDE_CODE_PLUGIN_DIRS !== undefined) {
      settingsPluginDirs = parsed.env.CLAUDE_CODE_PLUGIN_DIRS;
    }
  }
  const inlinePluginDirectories = settingsPluginDirs ?? env.CLAUDE_CODE_PLUGIN_DIRS;
  const inlinePlugins = yield* discoverInlinePluginSkillRoots(
    claudeLaunchArgPluginDirectories(config.launchArgs),
    inlinePluginDirectories,
    cwd,
    enabledPlugins,
    managedPluginNames,
    watch,
  );

  const [syncedSkillRoots, pluginSkillRootEntries] = yield* Effect.all(
    [
      syncedSkillsHidden
        ? Effect.succeed([] as ReadonlyArray<ClaudeSkillRoot>)
        : discoverSyncedSkillRoot(config, configDirPath, env, watch),
      discoverPluginSkillRoots(
        configDirPath,
        cwd,
        enabledPlugins,
        inlinePlugins.names,
        syncedBucket,
        env,
        watch,
      ),
    ],
    { concurrency: "unbounded" },
  );

  const roots: ReadonlyArray<ClaudeSkillRoot> = [
    ...(managedDirectory
      ? [{ directory: path.join(managedDirectory, ".claude", "skills"), scope: "user" as const }]
      : []),
    { directory: path.join(configDirPath, "skills"), scope: "user" },
    ...(cwd ? [{ directory: path.join(cwd, ".claude", "skills"), scope: "project" as const }] : []),
    ...claudeLaunchArgDirectories(config.launchArgs)
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => ({
        directory: path.join(path.resolve(cwd ?? ".", directory), ".claude", "skills"),
        scope: "project" as const,
      })),
    // Ahead of plugins: Claude Code reserves `anthropic-skills:` names for synced skills.
    ...syncedSkillRoots,
    ...inlinePlugins.roots,
    ...pluginSkillRootEntries,
  ];

  const scannedRoots = yield* Effect.forEach(
    roots,
    (root) =>
      Effect.gen(function* () {
        yield* watchPathPreStat(fileSystem, watch, root.directory);
        const singleSkill =
          root.prefix !== undefined &&
          (yield* watchedPathExists(fileSystem, watch, path.join(root.directory, "SKILL.md")));
        const entries = singleSkill
          ? [path.basename(root.directory)]
          : yield* fileSystem
              .readDirectory(root.directory)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        if (entries.length > 0) {
          mustExistPaths.add(root.directory);
        }
        const sortedEntries = [...entries].sort();
        const resolvedEntries = yield* Effect.forEach(
          sortedEntries,
          (entry) =>
            Effect.gen(function* () {
              const skillPath = singleSkill
                ? path.join(root.directory, "SKILL.md")
                : path.join(root.directory, entry, "SKILL.md");
              watchedPaths.add(skillPath);
              let preStat: PathStatSnapshot | undefined;
              if (canUseSettledCache) {
                const cachedFrontmatter = caches.frontmatter.get(skillPath);
                if (cachedFrontmatter !== undefined) {
                  const currentStat = yield* readPathStatSnapshot(fileSystem, skillPath);
                  preStat = currentStat;
                  if (!observedPreStats.has(skillPath)) {
                    observedPreStats.set(skillPath, currentStat);
                  }
                  if (
                    statSnapshotsMatch(currentStat, cachedFrontmatter.stat) &&
                    isPathStatSettled(currentStat, nowMs)
                  ) {
                    if (currentStat.exists) {
                      mustExistPaths.add(skillPath);
                    }
                    return { entry, skillPath, frontmatter: cachedFrontmatter.frontmatter };
                  }
                  caches.frontmatter.delete(skillPath);
                } else {
                  preStat = yield* readPathStatSnapshot(fileSystem, skillPath);
                  if (!observedPreStats.has(skillPath)) {
                    observedPreStats.set(skillPath, preStat);
                  }
                }
              }
              const contents = yield* fileSystem
                .readFileString(skillPath)
                .pipe(Effect.orElseSucceed(() => undefined));
              if (contents === undefined) {
                return { entry, skillPath, frontmatter: undefined };
              }
              mustExistPaths.add(skillPath);
              const frontmatter = parseSkillFrontmatter(contents);
              if (canUseSettledCache && preStat !== undefined && preStat.exists) {
                const postStat = yield* readPathStatSnapshot(fileSystem, skillPath);
                if (
                  postStat.exists &&
                  statSnapshotsMatch(preStat, postStat) &&
                  isPathStatSettled(postStat, nowMs)
                ) {
                  setBoundedMapEntry(
                    caches.frontmatter,
                    skillPath,
                    { stat: postStat, frontmatter },
                    MAX_SKILL_FRONTMATTER_CACHE_ENTRIES,
                  );
                }
              }
              return { entry, skillPath, frontmatter };
            }),
          { concurrency: "unbounded" },
        );
        return { root, singleSkill, resolvedEntries };
      }),
    { concurrency: "unbounded" },
  );

  const skillsByName = new Map<string, ServerProviderSkill>();
  for (const { root, singleSkill, resolvedEntries } of scannedRoots) {
    for (const { entry, skillPath, frontmatter } of resolvedEntries) {
      if (frontmatter === undefined || frontmatter.kind === "malformed") {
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
      });
    }
  }

  const result = [...skillsByName.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  if (canUseSettledCache) {
    const watchedList = [...watchedPaths];
    const watchedStats = yield* Effect.forEach(
      watchedList,
      (watchedPath) => readPathStatSnapshot(fileSystem, watchedPath),
      { concurrency: "unbounded" },
    );
    const snapshotPairs = watchedList.map(
      (watchedPath, index) => [watchedPath, watchedStats[index]!] as const,
    );
    const completedAtMs = yield* Clock.currentTimeMillis;
    const allConsistentAndSettled = snapshotPairs.every(([watchedPath, stat]) => {
      if (!isPathStatSettled(stat, completedAtMs)) return false;
      if (mustExistPaths.has(watchedPath) && !stat.exists) return false;
      const before = observedPreStats.get(watchedPath);
      if (before !== undefined && !statSnapshotsMatch(before, stat)) return false;
      return true;
    });
    if (allConsistentAndSettled) {
      setBoundedMapEntry(
        caches.discovery,
        cacheKey,
        { watchedPaths: snapshotPairs, skills: result },
        MAX_SKILL_DISCOVERY_CACHE_ENTRIES,
      );
    }
  }

  return result;
});
