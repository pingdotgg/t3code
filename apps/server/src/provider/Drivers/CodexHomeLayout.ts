import { ProviderDriverKind, type CodexSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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

// auth.lock guards the shadow home's private auth.json.
const PRIVATE_ENTRY_NAMES = new Set(["auth.json", "auth.lock", "models_cache.json"]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;

function isPrivateEntryName(entryName: string): boolean {
  return PRIVATE_ENTRY_NAMES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

const SQLITE_BACKUPS = "db-backups";
const SQLITE_LOCK = ".sqlite-maintenance.lock";
const SHADOW_LOCAL_ENTRY_NAMES = new Set([
  "log",
  "memories",
  "tmp",
  ".ds_store", // Finder maintains separate metadata for each directory.
  SQLITE_BACKUPS,
  SQLITE_LOCK,
]);
// Codex creates databases lazily. Mirroring individual files can pair one home's database
// with the other home's transaction log, even if the log did not exist during setup.
const SQLITE_ENTRY = /^(.*\.sqlite)(?:-(?:wal|shm|journal))?$/iu;
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set(["mcp-oauth-locks", "thread-writer-locks"]);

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

type ShadowHomes = { readonly sharedHomePath: string; readonly effectiveHomePath: string };

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals([
      "lstat",
      "realPath",
      "readLink",
      "makeDirectory",
      "readDirectory",
      "remove",
      "symlink",
    ]),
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
    return `Codex shadow home path '${this.effectiveHomePath}' must be separate from and cannot contain the shared home path '${this.sharedHomePath}'.`;
  }
}

function shadowHomeRecovery({ sharedHomePath, effectiveHomePath }: ShadowHomes): string {
  return `Stop T3 Code and Codex. Back up the shared home '${sharedHomePath}' and the shadow home '${effectiveHomePath}'. Keep each database with its WAL, SHM and journal. To start fresh, rename only the shadow folder to an unused name and restart T3 Code.`;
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
    return `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink. ${shadowHomeRecovery(this)}`;
  }
}

export class CodexShadowHomeSqliteConflictError extends Schema.TaggedError<CodexShadowHomeSqliteConflictError>()(
  "CodexShadowHomeSqliteConflictError",
  { ...CodexShadowHomeContext, entryName: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Codex cannot safely open '${this.entryName}' in the shadow home. T3 left the SQLite files unchanged. ${shadowHomeRecovery(this)}`;
  }
}

export class CodexShadowHomePrivateEntryConflictError extends Schema.TaggedError<CodexShadowHomePrivateEntryConflictError>()(
  "CodexShadowHomePrivateEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a private file. ${shadowHomeRecovery(this)}`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomeSqliteConflictError,
  CodexShadowHomePrivateEntryConflictError,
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

function isSingleFile(info: FileSystem.File.Info): boolean {
  return info.type === "File" && Option.getOrElse(info.nlink, () => 1n) === 1n;
}

type SqliteLocation = "local" | "shared" | "dangling";

const checkSqliteFiles = Effect.fn("CodexHomeLayout.checkSqliteFiles")(function* (
  homes: ShadowHomes,
  entries: ReadonlyArray<string>,
  sharedDirectory: string,
  shadowDirectory: string,
  sharedEntries: ReadonlyArray<string> | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = yield* HostProcess.isWindows;
  const files = new Map<string, SqliteLocation>();
  let backupLink: string | undefined;
  const conflict = (entryName: string, cause?: PlatformError.PlatformError) =>
    new CodexShadowHomeSqliteConflictError({ ...homes, entryName, cause });
  const inspect = <A>(name: string, read: Effect.Effect<A, PlatformError.PlatformError>) =>
    read.pipe(Effect.mapError((cause) => conflict(name, cause)));
  // SQLite can remove a sidecar between any two reads.
  const stat = (file: string) =>
    inspect(
      path.basename(file),
      fs.lstat(file).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined)),
    );
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    const fixedName = lower === SQLITE_BACKUPS || lower === SQLITE_LOCK;
    if (!fixedName && !SQLITE_ENTRY.test(entry)) continue;
    // POSIX must check the path Codex opens even on a case-insensitive volume.
    // Windows rejects every link, including a differently cased one on a case-sensitive volume.
    const entryName = fixedName && !windows ? lower : entry;
    const name = windows ? lower : entryName;
    const entryPath = path.join(shadowDirectory, entryName);
    let info = yield* stat(entryPath);
    if (!info) continue;
    const linked = info.type === "SymbolicLink";
    if (name === SQLITE_BACKUPS) {
      if (info.type === "Directory") continue;
      if (!sharedEntries || !linked) return yield* conflict(entryName);
    }
    if (linked) {
      // Windows derives logs from the supplied path even if the database is a link.
      if (windows) return yield* conflict(entryName);
      const target = yield* fs.readLink(entryPath).pipe(Effect.result);
      if (target._tag === "Failure") {
        // Another setup may already have replaced the backup link with a private folder.
        if (name === SQLITE_BACKUPS) {
          const current = yield* stat(entryPath);
          if (!current || current.type === "Directory") continue;
        }
        return yield* conflict(entryName, target.failure);
      }
      const link = target.success;
      const parent = path.dirname(link);
      const directory = yield* inspect(
        entryName,
        fs.realPath(path.isAbsolute(link) ? parent : `${shadowDirectory}${path.sep}${parent}`),
      );
      if (directory !== sharedDirectory || path.basename(link) !== entryName) {
        return yield* conflict(entryName);
      }
      info = yield* stat(path.join(sharedDirectory, entryName));
      if (name === SQLITE_BACKUPS) {
        if (info && info.type !== "Directory") return yield* conflict(entryName);
        backupLink = link;
        continue;
      }
    }
    if (info && !isSingleFile(info)) return yield* conflict(entryName);
    files.set(name, !info ? "dangling" : linked ? "shared" : "local");
  }

  const retired = [];
  let sharesDatabase = false;
  for (const [name, location] of files) {
    const database = SQLITE_ENTRY.exec(name)?.[1];
    if (!database) continue;
    const base = files.get(database);
    if (!base || base === "dangling") {
      // A missing database with a surviving log may still have committed work.
      if (
        !sharedEntries ||
        location !== "dangling" ||
        sharedEntries.some((entry) => SQLITE_ENTRY.exec(entry)?.[1] === database)
      ) {
        return yield* conflict(name);
      }
      retired.push(name);
    } else if (base === "shared") {
      if (location === "local") return yield* conflict(name);
      sharesDatabase = true;
    } else if (location !== "local") {
      return yield* conflict(name);
    }
  }

  // Linked POSIX databases need one maintenance lock even when the homes also have private databases.
  const lock = files.get(SQLITE_LOCK);
  // Keep a matching lock link after the last shared database retires. It may still be held.
  if (sharesDatabase && lock === "local") return yield* conflict(SQLITE_LOCK);
  if (sharesDatabase && !lock) {
    if (!sharedEntries) return yield* conflict(SQLITE_LOCK);
    const info = yield* stat(path.join(sharedDirectory, SQLITE_LOCK));
    if (info && !isSingleFile(info)) return yield* conflict(SQLITE_LOCK);
    yield* createSharedLink({ ...homes, fileSystem: fs, entryName: SQLITE_LOCK });
  }

  if (retired[0] !== undefined) {
    // Preserve empty legacy links outside the active namespace. Even a dangling WAL link
    // can prevent SQLite opening a new private database with that name.
    const saved = yield* inspect(
      retired[0],
      fs.makeTempDirectory({
        directory: shadowDirectory,
        prefix: ".t3-retired-sqlite-",
      }),
    );
    for (const name of retired) {
      const entry = path.join(shadowDirectory, name);
      if (
        (yield* stat(entry))?.type !== "SymbolicLink" ||
        (yield* stat(path.join(sharedDirectory, name)))
      ) {
        return yield* conflict(name);
      }
      yield* inspect(name, fs.rename(entry, path.join(saved, name)));
    }
  }
  return backupLink;
});

const retireBackupLink = Effect.fn("CodexHomeLayout.retireBackupLink")(function* (
  homes: ShadowHomes,
  link: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = path.join(homes.effectiveHomePath, SQLITE_BACKUPS);
  const conflict = () =>
    new CodexShadowHomeSqliteConflictError({ ...homes, entryName: SQLITE_BACKUPS });

  // POSIX rename can replace this empty file with a link, never a backup directory
  // another launch may already have created. The shared backups stay in place.
  const archive = yield* fs.makeTempDirectory({
    directory: homes.effectiveHomePath,
    prefix: ".t3-retired-sqlite-",
  });
  const saved = path.join(archive, SQLITE_BACKUPS);
  yield* fs.writeFileString(saved, "", { flag: "wx" });
  const moved = yield* fs.readLink(entry).pipe(
    Effect.filterOrFail((target) => target === link, conflict),
    Effect.andThen(fs.rename(entry, saved)),
    Effect.result,
  );
  if (moved._tag === "Failure") {
    yield* fs.remove(saved);
    yield* fs.remove(archive);
    const current = yield* fs
      .lstat(entry)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
    if (current && current.type !== "Directory") return yield* moved.failure;
  } else if ((yield* fs.readLink(saved)) !== link) {
    return yield* conflict();
  }
  yield* fs.makeDirectory(entry, { recursive: true });
  if ((yield* fs.lstat(entry)).type !== "Directory") return yield* conflict();
});

const removePrivateSymlink = Effect.fn("CodexHomeLayout.removePrivateSymlink")(function* (input: {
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

const createSharedLink = Effect.fn("CodexHomeLayout.createSharedLink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  yield* input.fileSystem.symlink(target, link).pipe(
    // A terminal and a provider check can initialize the same account concurrently.
    Effect.catchReason("PlatformError", "AlreadyExists", (_reason, error) =>
      input.fileSystem
        .readLink(link)
        .pipe(Effect.flatMap((current) => (current === target ? Effect.void : Effect.fail(error)))),
    ),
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

  const createLink = createSharedLink(input);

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

const inspectHome =
  (homes: ShadowHomes) =>
  <A>(
    operation: "readDirectory" | "realPath" | "lstat" | "makeDirectory",
    filePath: string,
    read: Effect.Effect<A, PlatformError.PlatformError>,
  ) =>
    read.pipe(
      Effect.mapError(
        (cause) =>
          new CodexShadowHomeFileSystemError({ ...homes, operation, path: filePath, cause }),
      ),
    );

// Only setup supplies the shared listing. Subsequent CLI launches check without changing links.
export const checkCodexShadowHome = Effect.fn("checkCodexShadowHome")(function* (
  layout: CodexHomeLayout,
  sharedEntries?: ReadonlyArray<string>,
) {
  const { sharedHomePath, effectiveHomePath } = layout;
  if (layout.mode !== "authOverlay" || !effectiveHomePath)
    return { shadowEntryNames: [], backupLink: undefined };
  const homes = { sharedHomePath, effectiveHomePath };
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inspect = inspectHome(homes);
  const realPath = (dir: string) => inspect("realPath", dir, fileSystem.realPath(dir));
  const [shadowEntryNames, sharedDirectory, shadowDirectory] = yield* Effect.all(
    [
      inspect("readDirectory", effectiveHomePath, fileSystem.readDirectory(effectiveHomePath)),
      realPath(homes.sharedHomePath),
      realPath(effectiveHomePath),
    ],
    { concurrency: "unbounded" },
  );
  // Renaming a shadow home during recovery must leave the shared home in place.
  const relative = path.relative(shadowDirectory, sharedDirectory);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) {
    return yield* new CodexShadowHomePathConflictError(homes);
  }
  const authPath = path.join(effectiveHomePath, "auth.json");
  const auth = yield* inspect(
    "lstat",
    authPath,
    fileSystem
      .lstat(authPath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined)),
  );
  if (auth && !isSingleFile(auth)) {
    return yield* new CodexShadowHomePrivateEntryConflictError({
      ...homes,
      entryName: "auth.json",
      path: authPath,
    });
  }

  const backupLink = yield* checkSqliteFiles(
    homes,
    shadowEntryNames,
    sharedDirectory,
    shadowDirectory,
    sharedEntries,
  );
  return { shadowEntryNames, backupLink };
});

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

  const homes = { sharedHomePath: layout.sharedHomePath, effectiveHomePath };
  const inspect = inspectHome(homes);
  const makeDirectory = (dir: string) =>
    inspect("makeDirectory", dir, fileSystem.makeDirectory(dir, { recursive: true }));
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

  const sharedEntryNames = yield* inspect(
    "readDirectory",
    layout.sharedHomePath,
    fileSystem.readDirectory(layout.sharedHomePath),
  );
  const { shadowEntryNames, backupLink } = yield* checkCodexShadowHome(layout, sharedEntryNames);

  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  for (const entryName of sharedEntryNames) {
    // On a case-insensitive volume, a link named Auth.json would share the login.
    const name = entryName.toLowerCase();
    if (
      !isPrivateEntryName(name) &&
      !SHADOW_LOCAL_ENTRY_NAMES.has(name) &&
      !SQLITE_ENTRY.test(name)
    ) {
      entries.add(entryName);
    }
  }

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) =>
      entryName !== "auth.json" && isPrivateEntryName(entryName)
        ? removePrivateSymlink({ fileSystem, ...homes, entryName })
        : Effect.void,
    { discard: true },
  );

  yield* Effect.forEach(
    entries,
    (entryName) => ensureSymlink({ fileSystem, ...homes, entryName }),
    { discard: true },
  );
  if (backupLink) {
    yield* retireBackupLink(homes, backupLink).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeSqliteConflictError({ ...homes, entryName: SQLITE_BACKUPS, cause }),
      }),
    );
  }
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
