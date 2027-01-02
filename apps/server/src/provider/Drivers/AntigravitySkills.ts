import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { compareEntryNames, resolveEntryType } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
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

/** Global ~/.gemini skill directories, which win name collisions with ~/.agents/skills. */
export function antigravityUserSkillDirectories(
  path: Path.Path,
  geminiHome: string,
): readonly [configSkills: string, cliSkills: string] {
  return [
    path.join(geminiHome, "config", "skills"),
    path.join(geminiHome, "antigravity-cli", "skills"),
  ];
}

export function antigravityUserAgentsSkillsDirectory(path: Path.Path, userHome: string): string {
  return path.join(userHome, ".agents", "skills");
}

/** T3's own file, inherited by the profile's skills.json, so a filter in skills.json is never T3's. */
export function antigravityAgentsSkillsConfigPath(path: Path.Path, profileDirectory: string) {
  return path.join(profileDirectory, "t3-agents-skills.json");
}

const ProfileSkillsConfigPath = Schema.Struct({ path: Schema.String });
const ProfileSkillsConfigJson = Schema.fromJsonString(
  Schema.Struct({
    inherits: Schema.optional(Schema.Array(ProfileSkillsConfigPath)),
    entries: Schema.optional(Schema.Array(ProfileSkillsConfigPath)),
  }),
);
const decodeProfileSkillsConfig = Schema.decodeUnknownOption(ProfileSkillsConfigJson);
export const encodeProfileSkillsConfig = Schema.encodeSync(ProfileSkillsConfigJson);

/** Whether T3 generated this profile skills.json, rather than the profile's owner. */
export function isGeneratedProfileSkillsConfig(
  path: Path.Path,
  input: { readonly profileDirectory: string; readonly userHome: string },
  text: string,
): boolean {
  const config = Option.getOrUndefined(decodeProfileSkillsConfig(text));
  // Decoding drops unknown keys such as include_only, so only an exact re-encode is ours.
  if (config === undefined || `${encodeProfileSkillsConfig(config)}\n` !== text) return false;
  const geminiHome = path.join(input.userHome, ".gemini");
  // Paths must be ours in our order, with no extras or duplicates.
  const isOurs = (
    references: ReadonlyArray<{ readonly path: string }> | undefined,
    ours: ReadonlyArray<string>,
  ) => {
    if (references === undefined) return true;
    const paths = references.map((reference) => reference.path);
    return (
      paths.length > 0 &&
      paths.join("\0") === ours.filter((target) => paths.includes(target)).join("\0")
    );
  };
  return (
    (config.inherits !== undefined || config.entries !== undefined) &&
    isOurs(config.inherits, [
      path.join(geminiHome, "config", "skills.json"),
      antigravityAgentsSkillsConfigPath(path, input.profileDirectory),
    ]) &&
    isOurs(config.entries, antigravityUserSkillDirectories(path, geminiHome))
  );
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
  Schema.fromJsonString(
    Schema.Struct({
      $schema: Schema.optional(Schema.Unknown),
      disabled: Schema.optional(Schema.Boolean),
      skills: Schema.optional(
        Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      ),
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
  readonly excludeNames: ReadonlySet<string>;
}

const EMPTY_SKILL_FILTER: SkillEntryFilter = {
  includeGroups: [],
  excludeNames: new Set(),
};

function matchesSkillFilter(entry: string, filter: SkillEntryFilter): boolean {
  for (const group of filter.includeGroups) {
    if (!group.includes(entry)) return false;
  }
  return !filter.excludeNames.has(entry);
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
      ? new Set([...parent.excludeNames, ...entry.exclude])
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

/** Matches `~/` for every agy version: one that cannot expand it must not load what the user filters. */
const isAgentsSkillsEntry = Effect.fnUntraced(function* (
  rawPath: string,
  baseDir: string,
  userHome: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
  return (
    (yield* realPath(resolveSkillsConfigPath(path, rawPath, baseDir, userHome))) ===
    (yield* realPath(antigravityUserAgentsSkillsDirectory(path, userHome)))
  );
});

/**
 * Which of `names` are also skill folders in ~/.gemini's skill directories or its skills.json.
 * Undefined when that skills.json lists ~/.agents/skills itself: the user's entry and filter decide.
 */
export const findAntigravityGeminiSkillNames = Effect.fn("findAntigravityGeminiSkillNames")(
  function* (input: {
    readonly names: ReadonlyArray<string>;
    readonly userHome: string;
    readonly expandsHome: boolean;
  }): Effect.fn.Return<
    ReadonlyArray<string> | undefined,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const geminiHome = path.join(input.userHome, ".gemini");
    const home = input.expandsHome ? input.userHome : undefined;
    const found = new Set<string>();
    let userListsAgentsSkills = false;
    const isSkillFolder = (directory: string) =>
      fileSystem.exists(path.join(directory, "SKILL.md")).pipe(Effect.orElseSucceed(() => false));

    const addEntry = Effect.fnUntraced(function* (entry: string, filter: SkillEntryFilter) {
      const folder =
        path.basename(entry).toLowerCase() === "skill.md" ? path.dirname(entry) : entry;
      if (yield* isSkillFolder(folder)) {
        const name = path.basename(folder);
        if (matchesSkillFilter(name, filter)) found.add(name);
        return;
      }
      const children = new Set(
        yield* fileSystem.readDirectory(folder).pipe(Effect.orElseSucceed(() => [])),
      );
      yield* Effect.forEach(
        input.names.filter(
          (name) => !found.has(name) && children.has(name) && matchesSkillFilter(name, filter),
        ),
        (name) =>
          isSkillFolder(path.join(folder, name)).pipe(
            Effect.map((isSkill) => isSkill && found.add(name)),
          ),
        { concurrency: 16, discard: true },
      );
    });

    const addConfig = Effect.fnUntraced(function* (
      configPath: string,
      filter: SkillEntryFilter,
      visited: ReadonlySet<string>,
    ): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
      if (visited.has(configPath) || visited.size > MAX_INHERIT_DEPTH) return;
      const config = Option.getOrUndefined(
        decodeSkillsConfig(
          yield* fileSystem.readFileString(configPath).pipe(Effect.orElseSucceed(() => "")),
        ),
      );
      const baseDir = path.dirname(configPath);
      for (const inherited of config?.inherits ?? []) {
        yield* addConfig(
          resolveSkillsConfigPath(path, inherited.path, baseDir, home),
          narrowSkillFilter(filter, inherited),
          new Set([...visited, configPath]),
        );
      }
      for (const entry of config?.entries ?? []) {
        if (yield* isAgentsSkillsEntry(entry.path, baseDir, input.userHome)) {
          userListsAgentsSkills = true;
        }
        if (userListsAgentsSkills) return;
        yield* addEntry(
          resolveSkillsConfigPath(path, entry.path, baseDir, home),
          narrowSkillFilter(filter, entry),
        );
      }
    });

    for (const directory of antigravityUserSkillDirectories(path, geminiHome)) {
      yield* addEntry(directory, EMPTY_SKILL_FILTER);
    }
    yield* addConfig(path.join(geminiHome, "config", "skills.json"), EMPTY_SKILL_FILTER, new Set());
    return userListsAgentsSkills ? undefined : input.names.filter((name) => found.has(name));
  },
);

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
  const makeBudget = (): ScanBudget => ({
    remainingBytes: MAX_SCAN_BYTES,
    remainingEntries: MAX_SCAN_ENTRIES,
  });
  let budget = makeBudget();
  let skipsUnreadableChildren = false;
  const skillsByName = new Map<string, ServerProviderSkill>();
  // The profile's skills.json references the global roots again; names are first-wins, so rescanning
  // a directory already scanned unfiltered adds nothing and only spends the budget.
  const scannedDirectories = new Set<string>();
  const profileSkillsConfigPath = path.resolve(input.profileDirectory, "config", "skills.json");
  const agentsSkillsConfigPath = path.resolve(
    antigravityAgentsSkillsConfigPath(path, input.profileDirectory),
  );
  let scansAgentsSkills = true;
  let userListsAgentsSkills = false;
  let agentsSkillsConfigFilter: SkillEntryFilter | undefined;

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
      if (filter.includeGroups.length === 0 && filter.excludeNames.size === 0) {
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
        ).pipe(
          Effect.catchTags({
            AntigravitySkillsProbeError: (error) =>
              skipsUnreadableChildren && error.reason === "filesystem-error"
                ? Effect.void
                : Effect.fail(error),
          }),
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
  ): Effect.fn.Return<void, AntigravitySkillsProbeError, FileSystem.FileSystem | Path.Path> {
    if (depth > MAX_INHERIT_DEPTH) return;
    const resolvedConfigPath = path.resolve(configPath);
    if (resolvedConfigPath === agentsSkillsConfigPath && depth > 0) {
      agentsSkillsConfigFilter = filter;
      return;
    }
    if (visitedConfigs.has(resolvedConfigPath)) return;
    const configInfo = yield* readIfPresent(
      fileSystem.stat(resolvedConfigPath),
      resolvedConfigPath,
    );
    if (configInfo?.type !== "File") return;
    const byteLimit = Math.min(MAX_SKILL_BYTES, budget.remainingBytes);
    if (configInfo.size > BigInt(byteLimit)) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: resolvedConfigPath,
      });
    }
    const raw = yield* readIfPresent(
      fileSystem.readFileString(resolvedConfigPath),
      resolvedConfigPath,
    );
    if (raw === undefined) return;
    budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
    if (resolvedConfigPath === profileSkillsConfigPath && raw !== "") {
      scansAgentsSkills = isGeneratedProfileSkillsConfig(path, input, raw);
    }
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
      if (scope === "user" && (yield* isAgentsSkillsEntry(entry.path, baseDir, input.userHome))) {
        userListsAgentsSkills = true;
      }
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
      configPath: profileSkillsConfigPath,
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

  // The user did not point Antigravity at ~/.agents/skills, so a large or unreadable collection there
  // costs only its own skills: it gets its own budget, and the other sources keep theirs.
  if (!userListsAgentsSkills && (scansAgentsSkills || agentsSkillsConfigFilter !== undefined)) {
    const sharedBudget = budget;
    budget = makeBudget();
    skipsUnreadableChildren = true;
    yield* (
      agentsSkillsConfigFilter === undefined
        ? scanDirectory(
            antigravityUserAgentsSkillsDirectory(path, input.userHome),
            "user",
            "directory",
          )
        : scanSkillsConfig(
            agentsSkillsConfigPath,
            input.profileDirectory,
            undefined,
            "user",
            agentsSkillsConfigFilter,
            new Set(),
            0,
          )
    ).pipe(Effect.catchTags({ AntigravitySkillsProbeError: () => Effect.void }));
    skipsUnreadableChildren = false;
    budget = sharedBudget;
  }

  /** The skill paths a plugin's manifest adds to its skills/ folder, or undefined when agy skips the plugin. */
  const readPluginSkillPaths = Effect.fn("readAntigravityPluginSkillPaths")(function* (
    pluginDirectory: string,
    enabled: boolean | undefined,
  ): Effect.fn.Return<
    ReadonlyArray<string> | undefined,
    AntigravitySkillsProbeError,
    FileSystem.FileSystem
  > {
    for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
      const manifestPath = path.join(pluginDirectory, ...segments);
      const info = yield* readIfPresent(fileSystem.stat(manifestPath), manifestPath);
      if (info?.type !== "File") continue;
      if (info.size > BigInt(Math.min(MAX_SKILL_BYTES, budget.remainingBytes))) {
        return yield* new AntigravitySkillsProbeError({
          reason: "scan-budget-exhausted",
          path: manifestPath,
        });
      }
      const raw = yield* readIfPresent(fileSystem.readFileString(manifestPath), manifestPath);
      if (raw === undefined) return undefined;
      budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
      const manifest = decodePluginManifest(raw.replace(/^\uFEFF/, ""));
      if (manifest._tag === "None") return undefined;
      const { $schema, disabled, skills } = manifest.value;
      // agy skips a manifest-disabled plugin unless config.json enables it.
      if (disabled === true && enabled !== true) return undefined;
      if (typeof $schema === "string" && $schema.startsWith(AGENT_PLUGINS_SCHEMA_PREFIX)) return [];
      return (typeof skills === "string" ? [skills] : (skills ?? [])).map((entry) =>
        path.resolve(pluginDirectory, entry),
      );
    }
    return undefined;
  });

  const pluginsDirectory = path.join(input.profileDirectory, "config", "plugins");
  const plugins = yield* readIfPresent(
    fileSystem.readDirectoryEntries(pluginsDirectory),
    pluginsDirectory,
  );
  if (plugins !== undefined && plugins.length > 0) {
    const configPath = path.join(input.profileDirectory, "config", "config.json");
    const configInfo = yield* readIfPresent(fileSystem.stat(configPath), configPath);
    if (configInfo?.type === "File" && configInfo.size > BigInt(MAX_SKILL_BYTES)) {
      return yield* new AntigravitySkillsProbeError({
        reason: "scan-budget-exhausted",
        path: configPath,
      });
    }
    const config =
      configInfo?.type === "File"
        ? yield* readIfPresent(fileSystem.readFileString(configPath), configPath)
        : undefined;
    const preferences = config === undefined ? undefined : decodePluginPreferences(config);
    const pluginPreferences = preferences?._tag === "Some" ? preferences.value.plugins : undefined;
    for (const { name: plugin, type } of plugins.toSorted(compareEntryNames)) {
      const enabled = pluginPreferences?.[plugin]?.enabled;
      if (enabled === false) continue;
      const pluginDirectory = path.join(pluginsDirectory, plugin);
      const pluginType = yield* readIfPresent(
        resolveEntryType(fileSystem, pluginDirectory, type),
        pluginDirectory,
      );
      if (pluginType !== "Directory") continue;
      const manifestSkillPaths = yield* readPluginSkillPaths(pluginDirectory, enabled);
      if (manifestSkillPaths === undefined) continue;
      yield* scanDirectory(
        path.join(pluginDirectory, "skills"),
        "user",
        "directory",
        EMPTY_SKILL_FILTER,
        plugin,
      );
      for (const skillPath of manifestSkillPaths) {
        yield* scanDirectory(skillPath, "user", "manifest", EMPTY_SKILL_FILTER, plugin);
      }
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
