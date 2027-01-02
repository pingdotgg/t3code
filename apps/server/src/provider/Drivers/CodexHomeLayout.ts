// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { CodexSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as PlatformError from "effect/PlatformError";
import { lock } from "proper-lockfile";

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

const SHADOW_CONFLICTS_DIRECTORY = ".t3-shadow-conflicts";
const SHADOW_LAYOUT_LOCK = ".t3-shadow-layout.lock";
// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set([
  "log",
  "memories",
  "tmp",
  ".DS_Store",
  SHADOW_CONFLICTS_DIRECTORY,
  SHADOW_LAYOUT_LOCK,
]);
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
    operation: Schema.Literals([
      "readLink",
      "makeDirectory",
      "realPath",
      "lock",
      "recoverConflict",
      "readDirectory",
      "remove",
      "rename",
      "symlink",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.operation === "recoverConflict") {
      return `Codex shadow home has an interrupted replacement recorded at '${this.path}'. Resolve the backup recorded there before restarting the provider.`;
    }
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

// Windows refuses symlinks without Developer Mode, but a junction needs no privilege.
// Junctions only link directories on local volumes, so they are only a fallback.
const linkSharedEntry = (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly target: string;
  readonly link: string;
  readonly isWindows: boolean;
}) =>
  input.fileSystem.symlink(input.target, input.link).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const isDirectory =
          input.isWindows &&
          (yield* input.fileSystem.stat(input.target).pipe(
            Effect.map((info) => info.type === "Directory"),
            Effect.orElseSucceed(() => false),
          ));
        if (!isDirectory) return yield* error;
        return yield* Effect.tryPromise({
          try: () => NodeFSP.symlink(input.target, input.link, "junction"),
          catch: () => error,
        });
      }),
    ),
  );

type ResolveConflict = (
  entryName: string,
) => Effect.Effect<boolean, CodexShadowHomeError, Path.Path>;

// Move the real shadow copy aside and link the shared one, or restore it and keep it local.
const replaceConflict = Effect.fn("CodexHomeLayout.replaceConflict")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly isWindows: boolean;
  readonly backupDirectory: Effect.Effect<string, PlatformError.PlatformError>;
  readonly pendingConflict: string;
}): Effect.fn.Return<boolean, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const inspected = yield* readLinkState({
    ...input,
    linkPath: path.join(input.effectiveHomePath, input.entryName),
  }).pipe(Effect.result);
  if (inspected._tag === "Failure") {
    yield* Effect.logWarning(
      `Could not inspect Codex shadow home entry '${input.entryName}'; it stays local until a later setup.`,
      { entryName: input.entryName, cause: inspected.failure },
    );
    return false;
  }
  if (inspected.success._tag !== "NotSymlink") return true;

  const moved: Array<{
    readonly name: string;
    readonly path: string;
    readonly backupPath: string;
  }> = [];
  const linked: Array<string> = [];
  const replace = Effect.gen(function* () {
    const name = input.entryName;
    const link = path.join(input.effectiveHomePath, name);
    const backupPath = path.join(yield* input.backupDirectory, name);
    yield* input.fileSystem.writeFileString(input.pendingConflict, `${backupPath}\n`);
    yield* input.fileSystem.rename(link, backupPath);
    moved.push({ name, path: link, backupPath });
    yield* linkSharedEntry({
      fileSystem: input.fileSystem,
      target: path.join(input.sharedHomePath, name),
      link,
      isWindows: input.isWindows,
    });
    linked.push(link);
    yield* input.fileSystem.remove(input.pendingConflict);
  });
  const fileSystemError = (
    operation: "remove" | "rename",
    failedPath: string,
    cause: PlatformError.PlatformError,
    entryName?: string,
    targetPath?: string,
  ) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: failedPath,
      ...(targetPath === undefined ? {} : { targetPath }),
      ...(entryName === undefined ? {} : { entryName }),
      cause,
    });
  const restore = Effect.gen(function* () {
    const failures: Array<CodexShadowHomeFileSystemError> = [];
    for (const link of [...linked].reverse()) {
      yield* input.fileSystem
        .remove(link)
        .pipe(
          Effect.catch((cause) =>
            Effect.sync(() => failures.push(fileSystemError("remove", link, cause))),
          ),
        );
    }
    for (const entry of [...moved].reverse()) {
      yield* input.fileSystem
        .rename(entry.backupPath, entry.path)
        .pipe(
          Effect.catch((cause) =>
            Effect.sync(() =>
              failures.push(
                fileSystemError("rename", entry.backupPath, cause, entry.name, entry.path),
              ),
            ),
          ),
        );
    }
    return failures;
  });

  // Interrupting between the move and the link would skip the restore.
  return yield* replace.pipe(
    Effect.andThen(
      Effect.forEach(
        moved,
        (entry) =>
          Effect.logWarning(
            `Moved Codex shadow home entry '${entry.name}' to '${entry.backupPath}' so the shared copy can be linked.`,
            { entryName: entry.name, path: entry.path, backupPath: entry.backupPath },
          ),
        { discard: true },
      ),
    ),
    Effect.as(true),
    Effect.catch((cause) =>
      Effect.gen(function* () {
        const restoreFailures = yield* restore;
        const annotations = {
          entryName: input.entryName,
          path: path.join(input.effectiveHomePath, input.entryName),
          cause,
        };
        // A shadow entry stranded in the backup directory would silently lose local state, so stop.
        if (restoreFailures.length > 0) {
          yield* Effect.logError(
            `Could not restore Codex shadow home entry '${input.entryName}' after a failed replacement.`,
            { ...annotations, restoreFailures },
          );
          return yield* restoreFailures[0]!;
        }
        yield* input.fileSystem
          .remove(input.pendingConflict, { force: true })
          .pipe(
            Effect.mapError((error) => fileSystemError("remove", input.pendingConflict, error)),
          );
        yield* Effect.logWarning(
          `Could not replace Codex shadow home entry '${input.entryName}' with a shared link; it stays local until a later setup.`,
          annotations,
        );
        return false;
      }),
    ),
    Effect.uninterruptible,
  );
});

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly isWindows: boolean;
  readonly resolveConflict: ResolveConflict;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink = linkSharedEntry({
    fileSystem: input.fileSystem,
    target,
    link,
    isWindows: input.isWindows,
  }).pipe(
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
  );

  if (state._tag === "NotSymlink") {
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      yield* input.resolveConflict(input.entryName);
      return;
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

  const operationError = (
    operation: CodexShadowHomeFileSystemError["operation"],
    operationPath: string,
    cause: unknown,
  ) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
      operation,
      path: operationPath,
      cause,
    });
  const canonical = (homePath: string) =>
    fileSystem
      .realPath(homePath)
      .pipe(Effect.mapError((error) => operationError("realPath", homePath, error)));
  const [sharedHome, shadowHome] = yield* Effect.all([
    canonical(layout.sharedHomePath),
    canonical(effectiveHomePath),
  ]);
  const relative = path.relative(shadowHome, sharedHome);
  if (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  ) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const lockPath = path.join(shadowHome, SHADOW_LAYOUT_LOCK);
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        lock(shadowHome, {
          realpath: false,
          lockfilePath: lockPath,
          retries: { retries: 8, minTimeout: 50, maxTimeout: 500 },
        }),
      catch: (cause) => operationError("lock", lockPath, cause),
    }),
    (release) => Effect.promise(() => release().catch(() => undefined)),
  );
  const conflictsPath = path.join(shadowHome, SHADOW_CONFLICTS_DIRECTORY);
  const pendingConflict = path.join(conflictsPath, "pending");
  const interrupted = yield* fileSystem
    .exists(pendingConflict)
    .pipe(Effect.mapError((cause) => operationError("recoverConflict", pendingConflict, cause)));
  if (interrupted) {
    return yield* operationError("recoverConflict", pendingConflict, null);
  }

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
  // Created only when a conflict needs it; the random suffix keeps runs from colliding.
  const backupDirectory = yield* Effect.cached(
    Effect.gen(function* () {
      yield* fileSystem.makeDirectory(conflictsPath, { recursive: true });
      const timestamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
      return yield* fileSystem.makeTempDirectory({
        directory: conflictsPath,
        prefix: `${timestamp}-`,
      });
    }),
  );
  const isWindows = yield* HostProcess.isWindows;
  // Without Developer Mode, Windows refuses to symlink a file, so its local copy stays put.
  const resolveConflict: ResolveConflict = (entryName) =>
    isWindows && !KNOWN_SHARED_DIRECTORY_NAMES.has(entryName)
      ? Effect.logDebug("Codex shadow home entry is not shared.", { entryName }).pipe(
          Effect.as(false),
        )
      : replaceConflict({
          fileSystem,
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          entryName,
          isWindows,
          backupDirectory,
          pendingConflict,
        });
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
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
        : Effect.void,
    { discard: true },
  );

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
        isWindows,
        resolveConflict,
      });
      // Without Developer Mode, Windows refuses to symlink a file, and Codex then creates its own
      // copy in the shadow home. Either way the entry stays local instead of disabling the provider.
      return isWindows && !KNOWN_SHARED_DIRECTORY_NAMES.has(entryName)
        ? linked.pipe(
            Effect.catchIf(
              (error) =>
                error._tag === "CodexShadowHomeFileSystemError" && error.operation === "symlink",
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
}, Effect.scoped);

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
