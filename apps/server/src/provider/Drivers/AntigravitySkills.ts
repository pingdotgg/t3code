import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { compareEntryNames, resolveEntryType } from "@t3tools/shared/directoryEntries";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { quoteColonPlainScalars } from "./skillFrontmatter.ts";

/** Match Python os.path.expanduser: USERPROFILE, then HOMEDRIVE+HOMEPATH on Windows; HOME elsewhere. */
export function resolveAntigravityUserHome(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  home: string,
): string {
  if (platform === "win32") {
    if (environment.USERPROFILE) return environment.USERPROFILE;
    if (environment.HOMEDRIVE && environment.HOMEPATH) {
      return `${environment.HOMEDRIVE}${environment.HOMEPATH}`;
    }
    return home;
  }
  return environment.HOME || home;
}

/** Global ~/.gemini skill directories; ~/.agents/skills is ignored because .agents/skills is project-only. */
export function antigravityUserSkillDirectories(
  path: Path.Path,
  geminiHome: string,
): readonly [configSkills: string, cliSkills: string] {
  return [
    path.join(geminiHome, "config", "skills"),
    path.join(geminiHome, "antigravity-cli", "skills"),
  ];
}

/** Scope of the skills agy bundles. agy activates only some of them, and lists those as commands. */
export const ANTIGRAVITY_BUILTIN_SKILL_SCOPE = "system";

const MAX_SKILL_BYTES = 1_000_000;
const MAX_SCAN_BYTES = 8_000_000;
const MAX_SCAN_ENTRIES = 10_000;
const MAX_INHERIT_DEPTH = 10;
// Typical frontmatter fits in one chunk, so most skills cost about this much of the scan budget.
const SKILL_READ_CHUNK_BYTES = 1024;

const SkillFrontmatter = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeSkillFrontmatter = Schema.decodeUnknownSync(SkillFrontmatter);
const SkillConfigEntry = Schema.Struct({
  path: Schema.String,
  include_only: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  exclude: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
const decodeSkillsConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      inherits: Schema.optional(Schema.NullOr(Schema.Array(SkillConfigEntry))),
      entries: Schema.optional(Schema.NullOr(Schema.Array(SkillConfigEntry))),
    }),
  ),
);
// agy reads only the first manifest present, and skips the plugin when that one does not parse.
export const ANTIGRAVITY_PLUGIN_MANIFEST_PATHS = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
] as const;
// agy ignores `skills` in an Agent Plugins manifest while its enable-agent-plugins-spec flag is on.
const AGENT_PLUGINS_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/";
const decodePluginManifest = Schema.decodeUnknownOption(
  // agy decodes like Go's encoding/json: null keeps the default, a string `disabled` is invalid.
  Schema.fromJsonString(
    Schema.Struct({
      disabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
      $schema: Schema.optional(Schema.Unknown),
      skills: Schema.optional(Schema.NullOr(Schema.ArrayEnsure(Schema.String))),
    }),
  ),
);
const decodePluginPreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
      ),
    }),
  ),
);

export class AntigravitySkillsProbeError extends Schema.TaggedError<AntigravitySkillsProbeError>()(
  "AntigravitySkillsProbeError",
  {
    reason: Schema.Literals(["scan-budget-exhausted", "filesystem-error"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "scan-budget-exhausted"
      ? `Antigravity skill discovery exceeded its scan limit at '${this.path}'.`
      : `Antigravity could not read skills at '${this.path}'.`;
  }
}

interface ScanBudget {
  remainingBytes: number;
  remainingEntries: number;
}

// A symlink loop (ELOOP, mapped to BadResource) resolves nowhere, like a dangling link.
const isSymlinkLoop = ({ reason }: PlatformError.PlatformError) =>
  reason._tag === "BadResource" &&
  typeof reason.cause === "object" &&
  reason.cause !== null &&
  "code" in reason.cause &&
  reason.cause.code === "ELOOP";

const readIfPresent = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
  path: string,
) =>
  effect.pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound" || isSymlinkLoop(cause)
          ? Effect.undefined
          : Effect.fail(
              new AntigravitySkillsProbeError({ reason: "filesystem-error", path, cause }),
            ),
    }),
  );

export const isSymlink = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readLink(filePath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** Reads a file within MAX_SKILL_BYTES (and any remaining scan budget), or undefined when missing. */
export const readAntigravityBoundedFile = Effect.fn("readAntigravityBoundedFile")(function* (
  filePath: string,
  budget?: ScanBudget,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* readIfPresent(fileSystem.stat(filePath), filePath);
  if (info?.type !== "File") return undefined;
  if (info.size > BigInt(Math.min(MAX_SKILL_BYTES, budget?.remainingBytes ?? MAX_SKILL_BYTES))) {
    return yield* new AntigravitySkillsProbeError({
      reason: "scan-budget-exhausted",
      path: filePath,
    });
  }
  const raw = yield* readIfPresent(fileSystem.readFileString(filePath), filePath);
  if (raw !== undefined && budget !== undefined) {
    budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
  }
  return raw;
});

/** The explicit `plugins.<name>.enabled` values in a GEMINI_HOME's config.json. */
const readAntigravityPluginPreferences = Effect.fn("readAntigravityPluginPreferences")(function* (
  configPath: string,
) {
  const config = yield* readAntigravityBoundedFile(configPath);
  const preferences = config === undefined ? undefined : decodePluginPreferences(config);
  return new Map(
    Object.entries(
      (preferences?._tag === "Some" ? preferences.value.plugins : undefined) ?? {},
    ).flatMap(([name, plugin]) =>
      plugin.enabled === undefined ? [] : [[name, plugin.enabled] as const],
    ),
  );
});

const readAntigravityPluginManifest = Effect.fn("readAntigravityPluginManifest")(function* (
  pluginDirectory: string,
  budget?: ScanBudget,
) {
  const path = yield* Path.Path;
  for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
    const raw = yield* readAntigravityBoundedFile(path.join(pluginDirectory, ...segments), budget);
    if (raw === undefined) continue;
    const decoded = decodePluginManifest(raw.replace(/^\uFEFF/, ""));
    if (decoded._tag === "None") return undefined;
    const { disabled, $schema, skills } = decoded.value;
    const agentPlugins =
      typeof $schema === "string" && $schema.startsWith(AGENT_PLUGINS_SCHEMA_PREFIX);
    return {
      disabled: disabled === true,
      agentPlugins,
      skillPaths: agentPlugins ? [] : (skills ?? []),
    };
  }
  return undefined;
});

/** Match the absolute target written by the linker without normalizing custom links. */
export const readAntigravityUserPluginLinkTarget = Effect.fn("readAntigravityUserPluginLinkTarget")(
  function* (link: string, userPluginsDirectory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fileSystem.readLink(link).pipe(
      Effect.map((target) =>
        target === path.join(userPluginsDirectory, path.basename(target)) ? target : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );
  },
);

export const readAntigravityPluginDirectoryLink = Effect.fn("readAntigravityPluginDirectoryLink")(
  function* (link: string, userPluginsDirectory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // A linked config folder is the user's to manage, like a linked plugins folder.
    if (yield* isSymlink(fileSystem, path.dirname(link))) return "foreign";
    return yield* fileSystem.readLink(link).pipe(
      Effect.map((target) =>
        path.resolve(path.dirname(link), target) === userPluginsDirectory ? "legacy" : "foreign",
      ),
      Effect.orElseSucceed(() => undefined),
    );
  },
);

interface AntigravityPluginEntry {
  readonly directory: string;
  readonly disabledByDefault: boolean;
  readonly agentPlugins: boolean;
  readonly skillPaths: ReadonlyArray<string>;
}

const readAntigravityPluginsFromConfig = Effect.fn("readAntigravityPluginsFromConfig")(function* (
  configDirectory: string,
  options?: {
    readonly inherited: ReadonlyMap<string, AntigravityPluginEntry>;
    readonly userPluginsDirectory: string;
    readonly replacesLegacyLink: boolean;
  },
  budget?: ScanBudget,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const normalizeName = (name: string) => (platform === "darwin" ? name.toLowerCase() : name);
  const pluginsDirectory = path.join(configDirectory, "plugins");
  const configPath = path.join(configDirectory, "config.json");
  const inherited = options?.inherited;
  const plugins = new Map<string, AntigravityPluginEntry>();
  const shadowed = new Set<string>();
  let preferences: ReadonlyMap<string, boolean> | undefined;
  if (inherited?.size) {
    preferences = yield* readAntigravityPluginPreferences(configPath);
  }
  const entries = options?.replacesLegacyLink
    ? undefined
    : yield* readIfPresent(fileSystem.readDirectoryEntries(pluginsDirectory), pluginsDirectory);
  for (const { name, type } of entries?.toSorted(compareEntryNames) ?? []) {
    const directory = path.join(pluginsDirectory, name);
    if (options !== undefined) {
      const target = yield* readAntigravityUserPluginLinkTarget(
        directory,
        options.userPluginsDirectory,
      );
      if (target !== undefined) continue;
      // Like the linker, a profile entry shadows a user plugin whose name differs in case.
      shadowed.add(normalizeName(name));
    }
    const entryType = yield* readIfPresent(
      resolveEntryType(fileSystem, directory, type),
      directory,
    );
    if (entryType !== "Directory") continue;
    preferences ??= yield* readAntigravityPluginPreferences(configPath);
    const enabled = preferences.get(name);
    if (enabled === false) continue;
    const manifest = yield* readAntigravityPluginManifest(directory, budget);
    // A plugin shipping `"disabled": true` loads only when config.json enables it by folder name.
    if (manifest === undefined || (manifest.disabled && enabled !== true)) continue;
    plugins.set(name, {
      directory,
      disabledByDefault: manifest.disabled,
      agentPlugins: manifest.agentPlugins,
      skillPaths: manifest.skillPaths,
    });
  }
  // The profile linker carries enabled overrides only into a profile-owned config file.
  let carriesOverrides: boolean | undefined;
  for (const [name, plugin] of inherited ?? []) {
    const enabled = preferences?.get(name);
    if (enabled === false || shadowed.has(normalizeName(name))) continue;
    if (plugin.disabledByDefault && enabled !== true) {
      carriesOverrides ??= !(yield* isSymlink(fileSystem, configPath));
      if (!carriesOverrides) continue;
    }
    plugins.set(name, plugin);
  }
  return plugins;
});

/** Enabled plugins in the user's ~/.gemini, by name, that a profile links and agy then loads. */
export const readAntigravityUserPlugins = Effect.fn("readAntigravityUserPlugins")(function* (
  userHome: string,
  budget?: ScanBudget,
) {
  const path = yield* Path.Path;
  return yield* readAntigravityPluginsFromConfig(
    path.resolve(userHome, ".gemini", "config"),
    undefined,
    budget,
  );
});

/** Plugins agy loads from the profile as it is on disk now. */
export const readAntigravityProfilePlugins = Effect.fn("readAntigravityProfilePlugins")(function* (
  profileDirectory: string,
) {
  const path = yield* Path.Path;
  return [
    ...(yield* readAntigravityPluginsFromConfig(path.resolve(profileDirectory, "config"))).values(),
  ];
});

/** Plugins agy loads from the profile once its next launch relinks the enabled user plugins. */
export const readAntigravityPlugins = Effect.fn("readAntigravityPlugins")(function* (
  input: {
    readonly profileDirectory: string;
    readonly userHome: string;
  },
  budget?: ScanBudget,
) {
  const path = yield* Path.Path;
  const configDirectory = path.resolve(input.profileDirectory, "config");
  const userPluginsDirectory = path.resolve(input.userHome, ".gemini", "config", "plugins");
  const windows = (yield* HostProcess.Platform) === "win32";
  const directoryLink = windows
    ? undefined
    : yield* readAntigravityPluginDirectoryLink(
        path.join(configDirectory, "plugins"),
        userPluginsDirectory,
      );
  const plugins = yield* readAntigravityPluginsFromConfig(
    configDirectory,
    windows || directoryLink === "foreign"
      ? undefined
      : {
          inherited: yield* readAntigravityUserPlugins(input.userHome, budget),
          userPluginsDirectory,
          replacesLegacyLink: directoryLink === "legacy",
        },
    budget,
  );
  return [...plugins]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, plugin]) => ({ name, ...plugin }));
});

type ParseYamlDocument = typeof import("yaml").parse;

function parseSkillFrontmatter(
  contents: string,
  fileName: string,
  parseYamlDocument: ParseYamlDocument,
) {
  const start = contents.indexOf("---");
  if (start === -1) return undefined;
  const end = contents.indexOf("---", start + 3);
  if (end === -1) return undefined;
  const yaml = contents.slice(start + 3, end).trim();
  // Antigravity reads plain scalar names and descriptions as text.
  const parse = (source: string) =>
    parseYamlDocument(source, { schema: "failsafe", customTags: ["null"] }) ?? {};
  try {
    let document: unknown;
    try {
      document = parse(yaml);
    } catch {
      // agy loads plain scalars containing ': ', which YAML rejects.
      document = parse(quoteColonPlainScalars(yaml));
    }
    const frontmatter = decodeSkillFrontmatter(document);
    const name = frontmatter.name || fileName.slice(0, -3);
    const description = frontmatter.description?.trim();
    // Native names are not trimmed. Do not rename one to fit the picker contract.
    if (!name || name !== name.trim()) return undefined;
    return { name, ...(description ? { description } : {}) };
  } catch {
    return undefined;
  }
}

/** The native loader orders child paths with Go's URL.EscapedPath encoding. */
function skillPathSortKey(entry: string) {
  return encodeURI(entry).replace(
    /[!'()*?#]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

const DASH = 0x2d;

/** Finds the byte offset after the second `---`, as parseSkillFrontmatter's indexOf calls do. */
function makeFrontmatterEndFinder() {
  let bytesSeen = 0;
  let dashes = 0;
  let markers = 0;
  return (chunk: Uint8Array) => {
    for (const byte of chunk) {
      bytesSeen += 1;
      dashes = byte === DASH ? dashes + 1 : 0;
      if (dashes === 3) {
        dashes = 0;
        markers += 1;
        if (markers === 2) return bytesSeen;
      }
    }
    return undefined;
  };
}

/** Reads through the frontmatter only, so skill bodies do not spend the scan budget. */
const readSkillFrontmatter = Effect.fn("readAntigravitySkill")(function* (
  skillPath: string,
  budget: ScanBudget,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* readIfPresent(fileSystem.stat(skillPath), skillPath);
  if (info?.type !== "File") return undefined;

  const byteLimit = Math.min(MAX_SKILL_BYTES, budget.remainingBytes);
  const findFrontmatterEnd = makeFrontmatterEndFinder();
  let frontmatterEnd: number | undefined;
  const chunks = yield* readIfPresent(
    fileSystem
      .stream(skillPath, { bytesToRead: byteLimit + 1, chunkSize: SKILL_READ_CHUNK_BYTES })
      .pipe(
        Stream.takeUntil((chunk) => (frontmatterEnd = findFrontmatterEnd(chunk)) !== undefined),
        Stream.runCollect,
      ),
    skillPath,
  );
  if (chunks === undefined) return undefined;
  const bytes = Buffer.concat(chunks);
  budget.remainingBytes -= bytes.byteLength;
  if ((frontmatterEnd ?? bytes.byteLength) > byteLimit) {
    return yield* new AntigravitySkillsProbeError({
      reason: "scan-budget-exhausted",
      path: skillPath,
    });
  }
  return bytes.toString("utf8", 0, frontmatterEnd);
});

interface SkillEntryFilter {
  readonly includeGroups: ReadonlyArray<ReadonlyArray<string>>;
  readonly excludeNames: ReadonlyArray<string>;
}

const EMPTY_SKILL_FILTER: SkillEntryFilter = {
  includeGroups: [],
  excludeNames: [],
};

function matchesSkillFilter(entry: string, filter: SkillEntryFilter): boolean {
  for (const group of filter.includeGroups) {
    if (!group.includes(entry)) return false;
  }
  return !filter.excludeNames.includes(entry);
}

function narrowSkillFilter(
  parent: SkillEntryFilter,
  entry: typeof SkillConfigEntry.Type,
): SkillEntryFilter {
  const includeGroups =
    entry.include_only && entry.include_only.length > 0
      ? [...parent.includeGroups, entry.include_only]
      : parent.includeGroups;
  const excludeNames =
    entry.exclude && entry.exclude.length > 0
      ? [...parent.excludeNames, ...entry.exclude]
      : parent.excludeNames;
  return { includeGroups, excludeNames };
}

/**
 * agy 1.5.30+ expands `~` and `~<separator>` to the home folder; `~name` stays relative. `home` is
 * unset for an older agy, and for a workspace config: agy loads nothing outside the workspace from one.
 */
function resolveSkillsConfigPath(
  path: Path.Path,
  rawPath: string,
  baseDir: string,
  home: string | undefined,
): string {
  if (
    home !== undefined &&
    (rawPath === "~" ||
      rawPath.startsWith("~/") ||
      (path.sep === "\\" && rawPath.startsWith("~\\")))
  ) {
    return path.join(home, rawPath.slice(1));
  }
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseDir, rawPath);
}

/** Keep read errors typed so workspace snapshots cannot cache partial results. */
export const discoverAntigravitySkills = Effect.fn("discoverAntigravitySkills")(function* (input: {
  readonly cwd: string;
  readonly userHome: string;
  /** The instance's GEMINI_HOME, where agy loads plugins from. */
  readonly profileDirectory: string;
  /** Whether this agy expands a leading `~` in the user's skills.json (1.5.30+). */
  readonly expandsHome: boolean;
}): Effect.fn.Return<
  ReadonlyArray<ServerProviderSkill>,
  AntigravitySkillsProbeError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [configSkills, cliSkills] = antigravityUserSkillDirectories(
    path,
    path.join(input.userHome, ".gemini"),
  );
  const [profileConfigSkills, profileCliSkills] = antigravityUserSkillDirectories(
    path,
    input.profileDirectory,
  );
  const userRoot = (directory: string) => ({ directory, scope: "user", agentRoot: false });
  const userSkillRoots = Effect.fn("antigravityUserSkillRoots")(function* (
    profile: string,
    global: string,
  ) {
    const info = yield* readIfPresent(fileSystem.lstat(profile), profile);
    if (info?.type === "SymbolicLink") {
      const target = yield* readIfPresent(fileSystem.readLink(profile), profile);
      const root = target === undefined ? global : path.resolve(path.dirname(profile), target);
      // Before profile preparation, a custom link and the global root can both supply skills.
      if (root !== global) return [userRoot(root), userRoot(global)];
    }
    if (info?.type !== "Directory") return [userRoot(global)];
    const entries = yield* readIfPresent(fileSystem.readDirectory(profile), profile);
    return [userRoot(entries?.length ? profile : global)];
  });
  const roots = [
    ...(yield* userSkillRoots(profileConfigSkills, configSkills)),
    { directory: path.resolve(input.cwd, ".gemini", "skills"), scope: "project", agentRoot: false },
    ...(yield* userSkillRoots(profileCliSkills, cliSkills)),
    { directory: path.resolve(input.cwd, ".agents", "skills"), scope: "project", agentRoot: true },
    { directory: path.resolve(input.cwd, ".agent", "skills"), scope: "project", agentRoot: true },
  ];
  const budget: ScanBudget = {
    remainingBytes: MAX_SCAN_BYTES,
    remainingEntries: MAX_SCAN_ENTRIES,
  };
  const skillsByName = new Map<string, ServerProviderSkill>();
  // The profile's skills.json references the global roots again; names are first-wins, so rescanning
  // a directory already scanned unfiltered adds nothing and only spends the budget.
  const scannedDirectories = new Set<string>();

  const addSkillFile = Effect.fn("addAntigravitySkillFile")(function* (
    skillPath: string,
    scope: string,
    pluginName?: string,
  ) {
    const fileName = path.basename(skillPath);
    if (fileName.toLowerCase() !== "skill.md" || !fileName.endsWith(".md")) return;
    const contents = yield* readSkillFrontmatter(skillPath, budget);
    if (contents === undefined || !contents.includes("---")) return;
    const { parse: parseYamlDocument } = yield* Effect.promise(() => import("yaml"));
    const skill = parseSkillFrontmatter(contents, fileName, parseYamlDocument);
    if (!skill || skillsByName.has(skill.name)) return;
    skillsByName.set(skill.name, {
      ...skill,
      path: skillPath,
      scope,
      enabled: true,
      ...(pluginName === undefined ? {} : { displayName: `${pluginName}:${skill.name}` }),
    });
  });

  const scanDirectory = Effect.fn("scanAntigravitySkillDirectory")(function* (
    directory: string,
    scope: string,
    mode: "directory" | "agent-root" | "child" | "manifest",
    filter: SkillEntryFilter = EMPTY_SKILL_FILTER,
    pluginName?: string,
    entryType: FileSystem.File.Type = "Unknown",
  ): Effect.fn.Return<void, AntigravitySkillsProbeError, FileSystem.FileSystem> {
    const type = yield* readIfPresent(
      resolveEntryType(fileSystem, directory, entryType),
      directory,
    );
    if (type === "File" && mode === "manifest") {
      if (budget.remainingEntries === 0) {
        return yield* new AntigravitySkillsProbeError({
          reason: "scan-budget-exhausted",
          path: directory,
        });
      }
      budget.remainingEntries -= 1;
      if (matchesSkillFilter(path.basename(path.dirname(directory)), filter)) {
        yield* addSkillFile(directory, scope, pluginName);
      }
      return;
    }
    if (type !== "Directory") return;
    if (pluginName === undefined && (mode === "directory" || mode === "manifest")) {
      const resolvedDirectory = path.resolve(directory);
      if (scannedDirectories.has(resolvedDirectory)) return;
      if (filter.includeGroups.length === 0 && filter.excludeNames.length === 0) {
        scannedDirectories.add(resolvedDirectory);
      }
    }
    const entries = yield* readIfPresent(fileSystem.readDirectoryEntries(directory), directory);
    if (entries === undefined) return;
    if (entries.length > budget.remainingEntries) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: directory,
      });
    }
    budget.remainingEntries -= entries.length;

    const sortedEntries = entries.toSorted(compareEntryNames);
    const skillFileName = sortedEntries.find(({ name }) => name.toLowerCase() === "skill.md")?.name;
    // agy treats the automatic .agent(s)/skills roots as collections.
    if (skillFileName !== undefined && mode !== "agent-root") {
      if (matchesSkillFilter(path.basename(directory), filter)) {
        yield* addSkillFile(path.join(directory, skillFileName), scope, pluginName);
      }
      return;
    }
    if (mode !== "child") {
      const children = sortedEntries
        .filter(({ name, type }) => type !== "File" && matchesSkillFilter(name, filter))
        .map(({ name, type }) => ({ name, type, sortKey: skillPathSortKey(name) }))
        .sort((left, right) =>
          left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0,
        );
      for (const { name, type } of children) {
        yield* scanDirectory(
          path.join(directory, name),
          scope,
          "child",
          EMPTY_SKILL_FILTER,
          pluginName,
          type,
        );
      }
    }
  });

  const scanSkillsConfig = Effect.fn("scanAntigravitySkillsConfig")(function* (
    configPath: string,
    baseDir: string,
    home: string | undefined,
    scope: string,
    filter: SkillEntryFilter,
    visitedConfigs: ReadonlySet<string>,
    depth: number,
  ): Effect.fn.Return<void, AntigravitySkillsProbeError, FileSystem.FileSystem> {
    if (depth > MAX_INHERIT_DEPTH) return;
    const resolvedConfigPath = path.resolve(configPath);
    if (visitedConfigs.has(resolvedConfigPath)) return;
    const raw = yield* readAntigravityBoundedFile(resolvedConfigPath, budget);
    if (raw === undefined) return;
    const parsed = decodeSkillsConfig(raw);
    if (parsed._tag === "None") return;

    const nextVisited = new Set(visitedConfigs);
    nextVisited.add(resolvedConfigPath);
    for (const inherited of parsed.value.inherits ?? []) {
      const inheritedPath = resolveSkillsConfigPath(path, inherited.path, baseDir, home);
      yield* scanSkillsConfig(
        inheritedPath,
        path.dirname(inheritedPath),
        home,
        scope,
        narrowSkillFilter(filter, inherited),
        nextVisited,
        depth + 1,
      );
    }
    for (const entry of parsed.value.entries ?? []) {
      const entryDirectory = resolveSkillsConfigPath(path, entry.path, baseDir, home);
      yield* scanDirectory(entryDirectory, scope, "manifest", narrowSkillFilter(filter, entry));
    }
  });

  for (const root of roots) {
    yield* scanDirectory(root.directory, root.scope, root.agentRoot ? "agent-root" : "directory");
  }

  for (const config of [
    {
      configPath: path.resolve(input.cwd, ".agents", "skills.json"),
      baseDir: input.cwd,
      home: undefined,
      scope: "project",
    },
    {
      configPath: path.resolve(input.cwd, ".agent", "skills.json"),
      baseDir: input.cwd,
      home: undefined,
      scope: "project",
    },
    // agy loads this one (GEMINI_HOME); at launch it references ~/.gemini's skill roots and skills.json.
    {
      configPath: path.join(input.profileDirectory, "config", "skills.json"),
      baseDir: path.join(input.profileDirectory, "config"),
      home: input.expandsHome ? input.userHome : undefined,
      scope: "user",
    },
    {
      configPath: path.join(input.userHome, ".gemini", "config", "skills.json"),
      baseDir: path.join(input.userHome, ".gemini", "config"),
      home: input.expandsHome ? input.userHome : undefined,
      scope: "user",
    },
  ]) {
    yield* scanSkillsConfig(
      config.configPath,
      config.baseDir,
      config.home,
      config.scope,
      EMPTY_SKILL_FILTER,
      new Set(),
      0,
    );
  }

  for (const plugin of yield* readAntigravityPlugins(input, budget)) {
    yield* scanDirectory(
      path.join(plugin.directory, "skills"),
      "user",
      "directory",
      EMPTY_SKILL_FILTER,
      plugin.name,
    );
    for (const skillPath of plugin.skillPaths) {
      const directory = path.resolve(plugin.directory, skillPath);
      yield* scanDirectory(directory, "user", "manifest", EMPTY_SKILL_FILTER, plugin.name);
    }
  }
  // agy unpacks its bundled skills into GEMINI_HOME. Scanned last so a user's skill of the same name
  // wins, and optional: one it cannot read, or a budget already spent, keeps the skills found so far.
  yield* scanDirectory(
    path.join(input.profileDirectory, "antigravity-acp", "builtin", "skills"),
    ANTIGRAVITY_BUILTIN_SKILL_SCOPE,
    "directory",
  ).pipe(Effect.catchTags({ AntigravitySkillsProbeError: () => Effect.void }));
  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});
