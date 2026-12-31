// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as PlatformError from "effect/PlatformError";
import { parse as parseToml } from "smol-toml";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;
const KNOWN_SHARED_DIRECTORY_NAMES: ReadonlySet<string> = new Set(KNOWN_SHARED_DIRECTORIES);

// auth.lock guards the shadow home's private auth.json.
const PRIVATE_ENTRY_NAMES = new Set(["auth.json", "auth.lock", "models_cache.json"]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;

function isPrivateEntryName(entryName: string): boolean {
  return PRIVATE_ENTRY_NAMES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

// Windows SQLite names -wal/-shm after the path it opens, so a linked database gets a second WAL.
// Shadow homes open the shared databases in place through CODEX_SQLITE_HOME instead.
const SQLITE_ENTRY_PATTERN = /\.sqlite(?:-wal|-shm|-journal)?$/i;

// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set(["log", "memories", "tmp", ".DS_Store"]);
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexSettings,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = resolveHomePath(path, home, config.homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: config.homePath.trim().length > 0 ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const override = `-c ${quoteCliArg(setting)}`;
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
}

const decodeHookStates = Schema.decodeUnknownSync(
  Schema.Struct({
    hooks: Schema.optional(
      Schema.Struct({
        state: Schema.optional(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              enabled: Schema.optional(Schema.Boolean),
              trusted_hash: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  }),
);

const parseHookStates = (configToml: string) =>
  decodeHookStates(parseToml(configToml)).hooks?.state ?? {};

const hookStateToml = (key: string, trustedHash: string, enabled: boolean | undefined) =>
  `${JSON.stringify(key)}={trusted_hash=${JSON.stringify(trustedHash)}${
    enabled === undefined ? "" : `,enabled=${enabled}`
  }}`;

/**
 * Codex keys hook approvals by the path under CODEX_HOME, so a shadow home misses those saved for
 * the shared home. Codex still compares the approved hash with the hook it loads.
 */
export const codexHookTrustLaunchArgs = Effect.fn("CodexHomeLayout.codexHookTrustLaunchArgs")(
  function* (layout: CodexHomeLayout, launchArgs: string) {
    const shadowHomePath = layout.effectiveHomePath;
    if (layout.mode !== "authOverlay" || shadowHomePath === undefined) return launchArgs;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // The config Codex loads: the shared one through its link, or the copy where links are refused.
    const configPath = path.join(shadowHomePath, "config.toml");
    const text = yield* fileSystem.readFileString(configPath).pipe(Effect.orElseSucceed(() => ""));
    if (!text.includes("trusted_hash")) return launchArgs;

    const realPath = (value: string) =>
      fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
    const states = yield* Effect.try({
      try: () => parseHookStates(text),
      catch: () => "unreadable" as const,
    }).pipe(
      // The parse error quotes the config, which can hold secrets.
      Effect.catch(() =>
        Effect.logWarning("Could not read Codex hook approvals for the shadow home.", {
          path: configPath,
        }).pipe(Effect.as<ReturnType<typeof parseHookStates>>({})),
      ),
    );

    // Codex resolves links in CODEX_HOME, but not in its default ~/.codex.
    const sharedPrefixes = [
      path.join(yield* realPath(layout.sharedHomePath), path.sep),
      path.join(layout.sharedHomePath, path.sep),
    ];
    const shadowRealPath = yield* realPath(shadowHomePath);
    const carried = new Map<string, string>();
    for (const [key, state] of Object.entries(states)) {
      const prefix = sharedPrefixes.find((candidate) => key.startsWith(candidate));
      if (prefix === undefined || state.trusted_hash === undefined) continue;
      const hook = key.slice(prefix.length);
      // Deeper paths are project hooks, whose keys do not depend on CODEX_HOME.
      if (hook.includes(path.sep)) continue;
      const shadowKey = path.join(shadowRealPath, hook);
      const own = states[shadowKey];
      if (own?.trusted_hash !== undefined) continue;
      carried.set(
        shadowKey,
        hookStateToml(shadowKey, state.trusted_hash, own?.enabled ?? state.enabled),
      );
    }
    if (carried.size === 0) return launchArgs;
    const override = `-c ${quoteCliArg(`hooks.state={${[...carried.values()].join(",")}}`)}`;
    return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
  },
);

export function withCodexSqliteHome(
  layout: CodexHomeLayout,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  // A root sqlite_home in the shared config.toml still wins over this, for every instance alike.
  if (layout.mode !== "authOverlay" || environment.CODEX_SQLITE_HOME?.trim()) return environment;
  return { ...environment, CODEX_SQLITE_HOME: layout.sharedHomePath };
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals(["readLink", "makeDirectory", "readDirectory", "remove", "symlink"]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

const isUnlinkedEntryError = (error: CodexShadowHomeError) =>
  error._tag === "CodexShadowHomeEntryConflictError" ||
  (error._tag === "CodexShadowHomeFileSystemError" && error.operation === "symlink");

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

const removeShadowSymlink = Effect.fn("CodexHomeLayout.removeShadowSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  /** Keep a link that still points into the shared home. */
  readonly onlyFromAnotherHome?: boolean;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const privatePath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: privatePath,
  });
  if (state._tag !== "Symlink") return;
  const target = path.resolve(input.effectiveHomePath, state.target);
  if (
    !input.onlyFromAnotherHome ||
    (path.basename(target) === input.entryName &&
      target !== path.join(input.sharedHomePath, input.entryName))
  ) {
    yield* input.fileSystem.remove(privatePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: privatePath,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
  }
});

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink = input.fileSystem.symlink(target, link).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "symlink",
          path: link,
          targetPath: target,
          entryName: input.entryName,
          cause,
        }),
    }),
    // Windows refuses symlinks without Developer Mode, but a junction needs no privilege.
    // Junctions only link directories on local volumes, so they are only a fallback.
    Effect.catch((error) =>
      Effect.gen(function* () {
        const isDirectory =
          (yield* HostProcess.isWindows) &&
          (yield* input.fileSystem.stat(target).pipe(
            Effect.map((info) => info.type === "Directory"),
            Effect.orElseSucceed(() => false),
          ));
        if (!isDirectory) return yield* error;
        return yield* Effect.tryPromise({
          try: () => NodeFSP.symlink(target, link, "junction"),
          catch: () => error,
        });
      }),
    ),
  );

  if (state._tag === "NotSymlink") {
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: input.entryName,
        linkPath: link,
        targetPath: target,
      });
    }

    if (input.entryName === "thread-writer-locks") {
      const lockNames = yield* input.fileSystem.readDirectory(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (lockNames.some((name) => name.endsWith(".lock") && name !== ".coordination.lock")) {
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
      }
    }

    yield* input.fileSystem.remove(link, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (resolvedExisting !== target) {
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    yield* createLink;
  }
});

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

// Files the user writes for Codex and Codex reads at session start.
const SHARED_SESSION_FILE_NAMES: ReadonlySet<string> = new Set([
  "config.toml",
  "AGENTS.md",
  "AGENTS.override.md",
  "hooks.json",
]);
const SESSION_FILE_COPIES = ".t3-shared-copies";

/**
 * Where the host refuses file links, the shadow home gets a copy of a shared session file. The
 * copy follows the shared file until Codex or the user changes it, then it is left alone.
 */
const copySharedSessionFile = Effect.fn("CodexHomeLayout.copySharedSessionFile")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, never, Path.Path> {
  const path = yield* Path.Path;
  const { fileSystem } = input;
  const local = path.join(input.effectiveHomePath, input.entryName);
  const copied = path.join(input.effectiveHomePath, SESSION_FILE_COPIES, input.entryName);
  const read = (filePath: string) =>
    fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));
  const source = yield* read(path.join(input.sharedHomePath, input.entryName));
  const current = yield* read(local);
  if (current === source) return;
  if (current !== undefined && current !== (yield* read(copied))) return;
  if (source === undefined) {
    // The shared file is gone, so its untouched copy goes too.
    return yield* fileSystem
      .remove(local, { force: true })
      .pipe(
        Effect.andThen(fileSystem.remove(copied, { force: true })),
        Effect.ignoreCause({ log: true }),
      );
  }
  yield* fileSystem
    .makeDirectory(path.dirname(copied), { recursive: true })
    .pipe(
      Effect.andThen(fileSystem.writeFileString(copied, source)),
      Effect.andThen(fileSystem.writeFileString(local, source)),
      Effect.ignoreCause({ log: true }),
    );
});

/**
 * Brings a shared session file created, changed or removed after setup into the shadow home.
 * Leaves a file the shadow home already has for itself alone.
 */
export const shareCodexSessionFile = Effect.fn("CodexHomeLayout.shareCodexSessionFile")(
  function* (layout: CodexHomeLayout, entryName: string) {
    const effectiveHomePath = layout.effectiveHomePath;
    if (layout.mode !== "authOverlay" || effectiveHomePath === undefined) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const input = {
      fileSystem,
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
      entryName,
    };
    if (!(yield* fileSystem.exists(path.join(layout.sharedHomePath, entryName)))) {
      // A link to a removed file reads as missing by itself; a copy has to be taken away.
      if (yield* HostProcess.isWindows) yield* copySharedSessionFile(input);
      return;
    }
    const state = yield* readLinkState({
      ...input,
      linkPath: path.join(effectiveHomePath, entryName),
    });
    if (state._tag === "Symlink") return;
    const linked =
      state._tag === "Missing"
        ? yield* ensureSymlink(input).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
        : false;
    if (!linked && (yield* HostProcess.isWindows)) yield* copySharedSessionFile(input);
  },
  Effect.ignoreCause({ log: true }),
);

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  if (layout.sharedHomePath === effectiveHomePath) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all(
    [
      makeDirectory(layout.sharedHomePath),
      makeDirectory(effectiveHomePath),
      ...KNOWN_SHARED_DIRECTORIES.map((directory) =>
        makeDirectory(path.join(layout.sharedHomePath, directory)),
      ),
    ],
    { concurrency: "unbounded" },
  );

  const readDirectoryEntries = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
    [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
    { concurrency: "unbounded" },
  );
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  if (!sharedEntryNames.includes("config.toml")) {
    // Codex saves project trust to config.toml. Without a shared one to link, it would write a
    // real file here that conflicts once the shared home gets its own.
    yield* fileSystem
      .writeFileString(path.join(layout.sharedHomePath, "config.toml"), "", { flag: "wx" })
      .pipe(Effect.ignore);
    entries.add("config.toml");
  }
  for (const entryName of sharedEntryNames) {
    if (
      !isPrivateEntryName(entryName) &&
      !SHADOW_LOCAL_ENTRY_NAMES.has(entryName) &&
      !SQLITE_ENTRY_PATTERN.test(entryName)
    ) {
      entries.add(entryName);
    }
  }

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) =>
      (entryName !== "auth.json" && isPrivateEntryName(entryName)) ||
      SQLITE_ENTRY_PATTERN.test(entryName)
        ? removeShadowSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
          })
        : entries.has(entryName) || isPrivateEntryName(entryName)
          ? Effect.void
          : // A link left from another shared home (CODEX_HOME changed) would keep serving its files.
            removeShadowSymlink({
              fileSystem,
              sharedHomePath: layout.sharedHomePath,
              effectiveHomePath,
              entryName,
              onlyFromAnotherHome: true,
            }),
    { discard: true },
  );

  const isWindows = yield* HostProcess.isWindows;
  if (isWindows) {
    // A copy of a shared session file that is gone has no link to dangle, so take it away.
    yield* Effect.forEach(
      SHARED_SESSION_FILE_NAMES,
      (entryName) =>
        entries.has(entryName)
          ? Effect.void
          : copySharedSessionFile({
              fileSystem,
              sharedHomePath: layout.sharedHomePath,
              effectiveHomePath,
              entryName,
            }),
      { discard: true },
    );
  }
  yield* Effect.forEach(
    entries,
    (entryName) => {
      if (isPrivateEntryName(entryName)) {
        return Effect.void;
      }
      const linked = ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
      });
      if (KNOWN_SHARED_DIRECTORY_NAMES.has(entryName)) return linked;
      const input = {
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
      };
      const keepLocal = (error: CodexShadowHomeError) =>
        Effect.logDebug("Codex shadow home entry is not shared.", {
          entryName,
          detail: error.message,
        });
      if (SHARED_SESSION_FILE_NAMES.has(entryName)) {
        // Without Developer Mode, Windows refuses to symlink a file, so the shadow home gets a
        // copy. Elsewhere a session file of its own is a mistaken setup and stays an error.
        return isWindows
          ? linked.pipe(
              Effect.catchIf(isUnlinkedEntryError, (error) =>
                keepLocal(error).pipe(Effect.andThen(copySharedSessionFile(input))),
              ),
            )
          : linked;
      }
      // Codex creates its own runtime files (session_index.jsonl, locks) in whichever home runs
      // first, so one that exists in both stays local instead of disabling the provider.
      return linked.pipe(
        Effect.catchIf(
          (error) =>
            error._tag === "CodexShadowHomeEntryConflictError" ||
            (isWindows && isUnlinkedEntryError(error)),
          keepLocal,
        ),
      );
    },
    { discard: true },
  );

  yield* ensureShadowAuthIsPrivate({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });
});

/**
 * Names of the shared home's session files as they change. Watches the folder, because editors
 * often replace a file.
 */
export const codexSharedFileChanges = (layout: CodexHomeLayout) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return fileSystem.watch(layout.sharedHomePath).pipe(
        Stream.map((event) => path.basename(event.path)),
        Stream.filter((name) => SHARED_SESSION_FILE_NAMES.has(name)),
      );
    }),
  ).pipe(Stream.ignoreCause({ log: true }));

/** Edits of the shared config.toml. */
export const codexSharedConfigChanges = (layout: CodexHomeLayout) =>
  codexSharedFileChanges(layout).pipe(
    Stream.filter((name) => name === "config.toml"),
    Stream.as(undefined),
  );

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
