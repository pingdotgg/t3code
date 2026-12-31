// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as PlatformError from "effect/PlatformError";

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

const isSharedEntryName = (entryName: string) =>
  !isPrivateEntryName(entryName) &&
  !SHADOW_LOCAL_ENTRY_NAMES.has(entryName) &&
  !SQLITE_ENTRY_PATTERN.test(entryName);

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
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const privatePath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: privatePath,
  });
  if (state._tag === "Symlink") {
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

/**
 * `keepLocalEntries` is for a home T3 Code chose: Codex may create a file there before the shared
 * home has one, and the user should not have to find and delete it for the provider to work.
 */
export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
  options?: { readonly keepLocalEntries: boolean },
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
  for (const entryName of sharedEntryNames) {
    if (isSharedEntryName(entryName)) entries.add(entryName);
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
        : Effect.void,
    { discard: true },
  );

  const isWindows = yield* HostProcess.isWindows;
  yield* Effect.forEach(
    entries,
    (entryName) => {
      if (isPrivateEntryName(entryName)) {
        return Effect.void;
      }
      const link = ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
      });
      const linked = options?.keepLocalEntries
        ? link.pipe(
            Effect.catchTags({
              CodexShadowHomeEntryConflictError: (error) =>
                Effect.logDebug("Codex shadow home entry is not shared.", {
                  entryName,
                  detail: error.message,
                }),
            }),
          )
        : link;
      // Without Developer Mode, Windows refuses to symlink a file, and Codex then creates its own
      // copy in the shadow home. Either way the entry stays local instead of disabling the provider.
      return isWindows && !KNOWN_SHARED_DIRECTORY_NAMES.has(entryName)
        ? linked.pipe(
            Effect.catchIf(
              (error) =>
                error._tag === "CodexShadowHomeEntryConflictError" ||
                (error._tag === "CodexShadowHomeFileSystemError" && error.operation === "symlink"),
              (error) =>
                Effect.logDebug("Codex shadow home entry is not shared.", {
                  entryName,
                  detail: error.message,
                }),
            ),
          )
        : linked;
    },
    { discard: true },
  );

  yield* ensureShadowAuthIsPrivate({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });
});

// Safe to duplicate where the homes are on different volumes. Others, like .credentials.json, are not.
const COPYABLE_CONFIG_FILES = new Set(["config.toml", "AGENTS.md", "AGENTS.override.md"]);

// Holds an empty file per mirrored entry, so a mirror can go when its shared file does.
const MIRRORED_ENTRIES_DIRECTORY = ".t3code-mirrored";

/**
 * Brings a shared file into a shadow home T3 Code owns where Windows refuses to symlink it. A hard
 * link needs no privilege, but an editor that replaces the file breaks it, so a newer shared file
 * replaces the local one, and a removed one takes its mirror with it.
 */
export const shareCodexFileWithoutSymlink = Effect.fn("shareCodexFileWithoutSymlink")(function* (
  layout: CodexHomeLayout,
  entryName: string,
) {
  if (layout.effectiveHomePath === undefined) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shared = path.join(layout.sharedHomePath, entryName);
  const local = path.join(layout.effectiveHomePath, entryName);
  const staged = `${local}.t3code-staged`;
  const marker = path.join(layout.effectiveHomePath, MIRRORED_ENTRIES_DIRECTORY, entryName);
  const modifiedAt = (info: FileSystem.File.Info) =>
    Option.match(info.mtime, { onNone: () => 0, onSome: (mtime) => mtime.getTime() });

  yield* Effect.gen(function* () {
    if (Option.isSome(yield* Effect.option(fileSystem.readLink(local)))) return;
    if (!(yield* fileSystem.exists(shared))) {
      if (!(yield* fileSystem.exists(marker))) return;
      yield* fileSystem.remove(local, { force: true });
      yield* fileSystem.remove(marker, { force: true });
      return;
    }
    const sharedInfo = yield* fileSystem.stat(shared);
    if (sharedInfo.type !== "File") return;
    const localInfo = yield* Effect.option(fileSystem.stat(local));
    if (Option.isSome(localInfo) && modifiedAt(localInfo.value) >= modifiedAt(sharedInfo)) return;
    yield* fileSystem.remove(staged, { force: true });
    yield* fileSystem
      .link(shared, staged)
      .pipe(
        Effect.catch((error) =>
          COPYABLE_CONFIG_FILES.has(entryName)
            ? fileSystem.copyFile(shared, staged)
            : Effect.fail(error),
        ),
      );
    yield* fileSystem.makeDirectory(path.dirname(marker), { recursive: true });
    yield* fileSystem.writeFileString(marker, "");
    yield* fileSystem.rename(staged, local);
  }).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
    Effect.catch((cause) =>
      Effect.logWarning("Codex account folder could not share a file.", { entryName, cause }),
    ),
  );
});

/** `shareCodexFileWithoutSymlink` for every shared file. Does nothing where symlinks work. */
export const shareCodexFilesWithoutSymlinks = Effect.fn("shareCodexFilesWithoutSymlinks")(
  function* (layout: CodexHomeLayout) {
    if (layout.effectiveHomePath === undefined || !(yield* HostProcess.isWindows)) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entryNames = yield* Effect.forEach(
      [layout.sharedHomePath, path.join(layout.effectiveHomePath, MIRRORED_ENTRIES_DIRECTORY)],
      (directory) => fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => [])),
    );
    yield* Effect.forEach(
      new Set(entryNames.flat().filter(isSharedEntryName)),
      (entryName) => shareCodexFileWithoutSymlink(layout, entryName),
      { concurrency: 8, discard: true },
    );
  },
);

/** Edits of the shared config.toml. Watches its folder, because editors often replace the file. */
export const codexSharedConfigChanges = (layout: CodexHomeLayout) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return fileSystem.watch(layout.sharedHomePath).pipe(
        Stream.filter((event) => path.basename(event.path) === "config.toml"),
        Stream.as(undefined),
      );
    }),
  ).pipe(Stream.ignoreCause({ log: true }));

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
