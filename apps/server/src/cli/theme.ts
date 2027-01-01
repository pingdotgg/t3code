// oxlint-disable effecttsgo/node-builtin-import -- publish commits and rollbacks
// move exact directory entries with rename, which the FileSystem service does
// not expose atomically.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import {
  EnvironmentThemeFile,
  EnvironmentThemeId,
  environmentThemeFileHasColors,
} from "@t3tools/contracts/server";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import { themeCssLoadsRemoteFiles } from "@t3tools/shared/themeCss";
import { BUILT_IN_THEME_IDS, UNPUBLISHABLE_THEME_IDS } from "@t3tools/shared/themePalettes";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { lock } from "proper-lockfile";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import {
  acquireThemePublishLock,
  CSS_LOADS_FILES,
  EnvironmentThemeRefusedError,
  MAX_THEME_FILE_BYTES,
  readPublishedThemes,
  readThemeFileGuarded,
} from "../environmentTheme.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag } from "./config.ts";
import { resolveHostCliHint } from "./invocation.ts";

const SparseSettings = Schema.Record(Schema.String, Schema.Unknown);
const decodeSettingsJson = Schema.decodeUnknownEffect(fromLenientJson(SparseSettings));
const encodeSettingsJson = Schema.encodeEffect(fromJsonStringPretty(SparseSettings));
const decodeThemeFileJsonExit = Schema.decodeUnknownExit(
  Schema.fromJsonString(EnvironmentThemeFile),
);
const isEnvironmentThemeId = Schema.is(EnvironmentThemeId);
const THEME_JSON_SUFFIX = /\.json$/i;

export class ThemeSettingsUnreadableError extends Schema.TaggedError<ThemeSettingsUnreadableError>()(
  "ThemeSettingsUnreadableError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read ${this.settingsPath}. Fix its permissions, then run this again.`;
  }
}

export class ThemeSettingsMalformedError extends Schema.TaggedError<ThemeSettingsMalformedError>()(
  "ThemeSettingsMalformedError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.settingsPath} is not a JSON object. Fix or remove it, then run this again.`;
  }
}

export class ThemeSettingsBusyError extends Schema.TaggedError<ThemeSettingsBusyError>()(
  "ThemeSettingsBusyError",
  { settingsPath: Schema.String, attempts: Schema.Number },
) {
  override get message(): string {
    return `${this.settingsPath} kept changing while writing (gave up after ${this.attempts} attempts). Try again.`;
  }
}

export class ThemeSettingsWriteError extends Schema.TaggedError<ThemeSettingsWriteError>()(
  "ThemeSettingsWriteError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not write ${this.settingsPath}.`;
  }
}

export class ThemeFileUnreadableError extends Schema.TaggedError<ThemeFileUnreadableError>()(
  "ThemeFileUnreadableError",
  { filePath: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Could not read ${this.filePath}.`;
  }
}

export class ThemeFileInvalidError extends Schema.TaggedError<ThemeFileInvalidError>()(
  "ThemeFileInvalidError",
  { filePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.filePath} is not a valid theme file. Use a theme exported from CabriCode, or a seeded file with name, appearance, canvas, and accent.`;
  }
}

export class ThemeFileTooLargeError extends Schema.TaggedError<ThemeFileTooLargeError>()(
  "ThemeFileTooLargeError",
  { filePath: Schema.String, limit: Schema.Number },
) {
  override get message(): string {
    return `${this.filePath} is larger than ${this.limit} bytes, which is more than a theme can publish.`;
  }
}

export class ThemeFileColorlessError extends Schema.TaggedError<ThemeFileColorlessError>()(
  "ThemeFileColorlessError",
  { filePath: Schema.String },
) {
  override get message(): string {
    return `${this.filePath} has no colors to publish.`;
  }
}

export class ThemePublishError extends Schema.TaggedError<ThemePublishError>()(
  "ThemePublishError",
  { themesDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not publish the theme into ${this.themesDir}.`;
  }
}

export class ThemeDestinationDirectoryError extends Schema.TaggedError<ThemeDestinationDirectoryError>()(
  "ThemeDestinationDirectoryError",
  { themeId: Schema.String, destinationPath: Schema.String },
) {
  override get message(): string {
    return `${this.destinationPath} is a directory, so the theme cannot be published as "${this.themeId}". Move it, or pass another id with --id.`;
  }
}

const isThemeDestinationDirectoryError = Schema.is(ThemeDestinationDirectoryError);

const INVALID_THEME_ID_REASON =
  "is not a valid theme id (lowercase letters, digits, and hyphens; not an appearance keyword)";

export class ThemeIdUnknownError extends Schema.TaggedError<ThemeIdUnknownError>()(
  "ThemeIdUnknownError",
  { themeId: Schema.String, known: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `No theme named "${this.themeId}". Available: ${this.known.join(", ")}. Publish one by passing a theme file instead of an id.`;
  }
}

export class ThemeIdInvalidError extends Schema.TaggedError<ThemeIdInvalidError>()(
  "ThemeIdInvalidError",
  { themeId: Schema.String },
) {
  override get message(): string {
    return `"${this.themeId}" ${INVALID_THEME_ID_REASON}.`;
  }
}

export class ThemeFileIdInvalidError extends Schema.TaggedError<ThemeFileIdInvalidError>()(
  "ThemeFileIdInvalidError",
  { themeId: Schema.String, filePath: Schema.String },
) {
  override get message(): string {
    return `"${this.themeId}" ${INVALID_THEME_ID_REASON}. Pass one with --id.`;
  }
}

export class ThemeIdFlagUnusedError extends Schema.TaggedError<ThemeIdFlagUnusedError>()(
  "ThemeIdFlagUnusedError",
  { themeId: Schema.String },
) {
  override get message(): string {
    return `--id names a theme file's published id, but "${this.themeId}" is a theme id, not a file.`;
  }
}

export class ThemeTargetMissingError extends Schema.TaggedError<ThemeTargetMissingError>()(
  "ThemeTargetMissingError",
  { clearCommand: Schema.String },
) {
  override get message(): string {
    return `Provide a theme id or file, or run \`${this.clearCommand}\` to remove the theme.`;
  }
}

const envT3Home = Config.String("T3CODE_HOME").pipe(Config.option);
const DEV_STATE_PLACEHOLDER_URL = new URL("http://localhost");

const hasLiveServer = (statePath: string) =>
  readPersistedServerRuntimeState(statePath).pipe(
    Effect.map((state) => Option.isSome(state) && isProcessAlive(state.value.pid)),
    Effect.orElseSucceed(() => false),
  );

export const resolveSettingsPaths = Effect.fn(function* (explicitBaseDir: Option.Option<string>) {
  const envHome = Option.filter(yield* envT3Home, (value) => value.trim().length > 0);
  const configuredBaseDir = Option.orElse(explicitBaseDir, () => envHome);
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(configuredBaseDir));
  const userdataPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
    baseDirIsExplicit: Option.isSome(configuredBaseDir),
  });
  // A dev server with an implicit home keeps its state in `dev`; follow it unless a
  // `userdata` server is running too, the same order `t3 pair` checks.
  let derivedPaths = userdataPaths;
  if (
    Option.isNone(configuredBaseDir) &&
    !(yield* hasLiveServer(userdataPaths.serverRuntimeStatePath))
  ) {
    const devPaths = yield* ServerConfig.deriveServerPaths(baseDir, DEV_STATE_PLACEHOLDER_URL);
    if (yield* hasLiveServer(devPaths.serverRuntimeStatePath)) derivedPaths = devPaths;
  }
  return {
    settingsPath: derivedPaths.settingsPath,
    themesDir: derivedPaths.environmentThemesDir,
  };
});

/** Propagate read errors to avoid overwriting unread settings with a sparse file. */
export const readSettingsObject = Effect.fn(function* (settingsPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs
    .exists(settingsPath)
    .pipe(Effect.mapError((cause) => new ThemeSettingsUnreadableError({ settingsPath, cause })));
  if (!exists) return { raw: "", settings: {} };

  const raw = yield* fs
    .readFileString(settingsPath)
    .pipe(Effect.mapError((cause) => new ThemeSettingsUnreadableError({ settingsPath, cause })));
  if (raw.trim().length === 0) return { raw, settings: {} };

  const settings = yield* decodeSettingsJson(raw).pipe(
    Effect.mapError((cause) => new ThemeSettingsMalformedError({ settingsPath, cause })),
  );
  return { raw, settings };
});

/** The server's in-process semaphore cannot serialize writes from this process. */
const CONCURRENT_WRITE_ATTEMPTS = 5;

const SETTINGS_LOCK_RETRIES = 20;
const SETTINGS_LOCK_STALE_MS = 30_000;

const isLockedError = (cause: unknown) =>
  (cause as { readonly code?: unknown } | null)?.code === "ELOCKED";

/**
 * Rewrites only the keys `update` changes; a running server picks the file up as it is saved.
 * The lock serializes separate CLI processes, whose read-check-rename would otherwise each
 * write back the keys they read and silently drop the other process's update.
 */
export const updateSettingsFile = Effect.fn(function* (
  settingsPath: string,
  update: (settings: Readonly<Record<string, unknown>>) => Record<string, unknown>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
    Effect.mapError((cause) => new ThemeSettingsWriteError({ settingsPath, cause })),
  );
  const targetDirectory = path.dirname(targetPath);
  yield* fs
    .makeDirectory(targetDirectory, { recursive: true })
    .pipe(Effect.mapError((cause) => new ThemeSettingsWriteError({ settingsPath, cause })));
  const canonicalDirectory = yield* fs
    .realPath(targetDirectory)
    .pipe(Effect.mapError((cause) => new ThemeSettingsWriteError({ settingsPath, cause })));
  const lockTargetPath = path.join(canonicalDirectory, path.basename(targetPath));
  const lockfilePath = path.join(canonicalDirectory, `.${path.basename(targetPath)}.lock`);

  const attemptUpdate = Effect.gen(function* () {
    const { raw, settings } = yield* readSettingsObject(settingsPath);
    const contents = yield* encodeSettingsJson(update(settings));
    yield* writeFileStringAtomically({
      filePath: lockTargetPath,
      contents: `${contents}\n`,
      // The server does not take the lock, and a process suspended past its lease loses it, so
      // the file can still change until the rename.
      beforeRename: fs.readFileString(lockTargetPath).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((current) =>
          current === raw
            ? Effect.void
            : Effect.fail(
                new ThemeSettingsBusyError({ settingsPath, attempts: CONCURRENT_WRITE_ATTEMPTS }),
              ),
        ),
      ),
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(new ThemeSettingsWriteError({ settingsPath, cause })),
      }),
    );
  });

  yield* Effect.scoped(
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          lock(lockTargetPath, {
            realpath: false,
            lockfilePath,
            stale: SETTINGS_LOCK_STALE_MS,
            retries: {
              retries: SETTINGS_LOCK_RETRIES,
              factor: 1.5,
              minTimeout: 20,
              maxTimeout: 200,
            },
            // The check before the rename covers a lost lease; the default handler throws.
            onCompromised: () => {},
          }),
        catch: (cause) =>
          isLockedError(cause)
            ? new ThemeSettingsBusyError({ settingsPath, attempts: SETTINGS_LOCK_RETRIES })
            : new ThemeSettingsWriteError({ settingsPath, cause }),
      }),
      (release) => Effect.promise(() => release().catch(() => undefined)),
    ).pipe(
      Effect.andThen(
        attemptUpdate.pipe(
          Effect.retry({
            times: CONCURRENT_WRITE_ATTEMPTS - 1,
            while: (error) => error._tag === "ThemeSettingsBusyError",
          }),
        ),
      ),
    ),
  );
});

const writeDefaultTheme = Effect.fn(function* (input: {
  readonly settingsPath: string;
  readonly themeId: string;
}) {
  const setAt = DateTime.formatIso(yield* DateTime.now);
  yield* updateSettingsFile(input.settingsPath, (settings) =>
    input.themeId.length > 0
      ? // The timestamp lets clients reapply the same theme.
        { ...settings, defaultTheme: input.themeId, defaultThemeSetAt: setAt }
      : Object.fromEntries(
          Object.entries(settings).filter(
            ([key]) => key !== "defaultTheme" && key !== "defaultThemeSetAt",
          ),
        ),
  );
});

const publishThemeFile = Effect.fn(function* (input: {
  readonly themesDir: string;
  readonly filePath: string;
  readonly explicitId: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* fs
    .stat(input.filePath)
    .pipe(
      Effect.mapError((cause) => new ThemeFileUnreadableError({ filePath: input.filePath, cause })),
    );
  if (info.type !== "File") {
    return yield* new ThemeFileUnreadableError({ filePath: input.filePath });
  }
  if (Number(info.size) > MAX_THEME_FILE_BYTES) {
    return yield* new ThemeFileTooLargeError({
      filePath: input.filePath,
      limit: MAX_THEME_FILE_BYTES,
    });
  }

  const resolvedSource = yield* fs
    .realPath(input.filePath)
    .pipe(
      Effect.mapError((cause) => new ThemeFileUnreadableError({ filePath: input.filePath, cause })),
    );
  const raw = readThemeFileGuarded(resolvedSource, MAX_THEME_FILE_BYTES);
  if (raw === null) {
    return yield* new ThemeFileUnreadableError({ filePath: input.filePath });
  }

  const decoded = decodeThemeFileJsonExit(raw);
  if (decoded._tag === "Failure") {
    return yield* new ThemeFileInvalidError({ filePath: input.filePath, cause: decoded.cause });
  }
  if (!environmentThemeFileHasColors(decoded.value)) {
    return yield* new ThemeFileColorlessError({ filePath: input.filePath });
  }

  const fileBasename = path.basename(input.filePath).replace(THEME_JSON_SUFFIX, "");
  const themeId = Option.getOrElse(input.explicitId, () => fileBasename);
  // Match watcher validation so published files will not be skipped.
  if (!isEnvironmentThemeId(themeId) || UNPUBLISHABLE_THEME_IDS.has(themeId)) {
    return yield* new ThemeFileIdInvalidError({ themeId, filePath: input.filePath });
  }
  if (decoded.value.css !== undefined && themeCssLoadsRemoteFiles(decoded.value.css)) {
    return yield* new EnvironmentThemeRefusedError({
      themeId,
      problem: CSS_LOADS_FILES,
    });
  }

  const destinationPath = path.join(input.themesDir, `${themeId}.json`);
  const stagingPath = `${destinationPath}.staging-${process.pid}`;
  const whileLocked = yield* acquireThemePublishLock(input.themesDir, themeId);

  const publishFailure = (cause: unknown) =>
    new ThemePublishError({ themesDir: input.themesDir, cause });

  const destinationIsDirectory = yield* Effect.try({
    try: () => NodeFS.lstatSync(destinationPath, { throwIfNoEntry: false })?.isDirectory() ?? false,
    catch: publishFailure,
  });
  if (destinationIsDirectory) {
    return yield* new ThemeDestinationDirectoryError({ themeId, destinationPath });
  }

  const publishedBefore = yield* readPublishedThemes(input.themesDir);

  // O_EXCL prevents following a symlink at the predictable staging path.
  // Preserve bytes exactly: even an added newline could exceed the watcher's size limit.
  const stagedIno = yield* Effect.try({
    try: () => {
      try {
        NodeFS.unlinkSync(stagingPath);
      } catch {}
      const fd = NodeFS.openSync(
        stagingPath,
        NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL,
        0o644,
      );
      try {
        NodeFS.writeFileSync(fd, raw);
        return NodeFS.fstatSync(fd).ino;
      } finally {
        NodeFS.closeSync(fd);
      }
    },
    catch: publishFailure,
  });

  const backupPath = yield* Effect.try({
    try: () => {
      // A fresh path leaves any backup from a crashed publish intact.
      const rollbackPath = `${destinationPath}.rollback-${NodeCrypto.randomUUID()}`;
      // A rename onto a regular file rejects a directory even if it appeared after lstat.
      const fd = NodeFS.openSync(rollbackPath, "wx", 0o600);
      let saved = false;
      try {
        NodeFS.closeSync(fd);
        NodeFS.renameSync(destinationPath, rollbackPath);
        saved = true;
        return rollbackPath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        if (NodeFS.lstatSync(destinationPath, { throwIfNoEntry: false })?.isDirectory()) {
          throw new ThemeDestinationDirectoryError({ themeId, destinationPath });
        }
        throw error;
      } finally {
        if (!saved) {
          try {
            NodeFS.unlinkSync(rollbackPath);
          } catch {}
        }
      }
    },
    catch: (cause) => (isThemeDestinationDirectoryError(cause) ? cause : publishFailure(cause)),
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        try {
          NodeFS.unlinkSync(stagingPath);
        } catch {}
      }),
    ),
  );

  const revert = whileLocked(
    Effect.sync(() => {
      try {
        NodeFS.unlinkSync(stagingPath);
      } catch {}
      try {
        // Only replace this process's inode or an empty destination; concurrent publishers win.
        const destinationIno = (() => {
          try {
            return NodeFS.lstatSync(destinationPath).ino;
          } catch {
            return null;
          }
        })();
        if (backupPath !== null) {
          if (destinationIno === null || destinationIno === stagedIno) {
            NodeFS.renameSync(backupPath, destinationPath);
          } else {
            NodeFS.unlinkSync(backupPath);
          }
        } else if (destinationIno === stagedIno) {
          NodeFS.unlinkSync(destinationPath);
        }
      } catch {}
    }),
  );
  const cleanup = Effect.sync(() => {
    try {
      if (backupPath !== null) NodeFS.unlinkSync(backupPath);
    } catch {}
  });

  yield* Effect.try({
    try: () => NodeFS.renameSync(stagingPath, destinationPath),
    catch: publishFailure,
  }).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const published = yield* readPublishedThemes(input.themesDir);
        const ids = new Set(published.map(({ id }) => id));
        if (!ids.has(themeId) || publishedBefore.some(({ id }) => !ids.has(id))) {
          return yield* new EnvironmentThemeRefusedError({
            themeId,
            problem: `could not be published. Check the theme count and total size in ${input.themesDir}.`,
          });
        }
      }),
    ),
    Effect.onError(() => revert),
  );

  return { themeId, revert, cleanup };
});

/** Web and desktop cannot resolve the mobile default, and mobile does not follow this setting. */
const resolvableThemeIds = Effect.fn(function* (themesDir: string) {
  const published = yield* readPublishedThemes(themesDir);
  return [...BUILT_IN_THEME_IDS, ...published.map((theme) => theme.id)].toSorted();
});

const themeSetCommand = Command.make("set", {
  baseDir: baseDirFlag,
  id: Flag.String("id").pipe(
    Flag.withDescription("Theme id to publish a file under, instead of its filename."),
    Flag.optional,
  ),
  theme: Argument.String("theme").pipe(
    Argument.withDescription(
      'A theme id (a built-in, or one this machine publishes, where themes/nightfall.json is "nightfall"), or a path to a theme JSON file to publish and set in one step.',
    ),
  ),
}).pipe(
  Command.withDescription(
    "Set the environment's theme. The web app this server serves and the desktop app on this machine switch to it; a desktop app connected from another machine does not.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let target = yield* expandHomePath(flags.theme.trim());
      if (target.length === 0) {
        return yield* new ThemeTargetMissingError({
          clearCommand: yield* resolveHostCliHint("theme clear", flags.baseDir),
        });
      }
      const paths = yield* resolveSettingsPaths(flags.baseDir);

      // A bare theme id must not publish a same-named file that happens to exist in cwd.
      const looksLikePath =
        THEME_JSON_SUFFIX.test(target) ||
        target.includes("/") ||
        target.includes("\\") ||
        target.startsWith("~");
      if (looksLikePath) {
        // Spaces stay part of the path when the argument names a file as typed. Win32 drops
        // trailing spaces from ordinary paths, so only leading ones can name another file there.
        const expanded = yield* expandHomePath(flags.theme);
        const asTyped =
          (yield* HostProcess.Platform) === "win32" && !expanded.startsWith("\\\\?\\")
            ? expanded.replace(/ +$/, "")
            : expanded;
        const info = yield* fs.stat(asTyped).pipe(Effect.option);
        if (Option.isSome(info) && info.value.type === "File") target = asTyped;
      }
      const targetIsFile =
        looksLikePath && (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)));
      let themeId: string;
      let revertPublish: Effect.Effect<void> = Effect.void;
      let cleanupPublish: Effect.Effect<void> = Effect.void;
      if (targetIsFile) {
        yield* readSettingsObject(paths.settingsPath);
        const published = yield* publishThemeFile({
          themesDir: paths.themesDir,
          filePath: target,
          explicitId: flags.id,
        });
        themeId = published.themeId;
        revertPublish = published.revert;
        cleanupPublish = published.cleanup;
      } else if (looksLikePath) {
        return yield* new ThemeFileUnreadableError({ filePath: target });
      } else if (Option.isSome(flags.id)) {
        return yield* new ThemeIdFlagUnusedError({ themeId: target });
      } else if (isEnvironmentThemeId(target)) {
        const known = yield* resolvableThemeIds(paths.themesDir);
        if (!known.includes(target)) {
          return yield* new ThemeIdUnknownError({ themeId: target, known });
        }
        themeId = target;
      } else {
        return yield* new ThemeIdInvalidError({ themeId: target });
      }

      yield* writeDefaultTheme({ settingsPath: paths.settingsPath, themeId }).pipe(
        Effect.onError(() => revertPublish),
      );
      yield* cleanupPublish;
      yield* Console.log(
        targetIsFile
          ? `Published ${target} as "${themeId}" and set it as the environment theme.\n`
          : `Environment theme set to "${themeId}" in ${paths.settingsPath}.\n`,
      );
    }).pipe(
      Effect.scoped,
      // Without a cause, the message is the whole story: print it, not a stack.
      Effect.catchIf(
        (error) => error.cause === undefined,
        (error) =>
          Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
      ),
    ),
  ),
);

const themeClearCommand = Command.make("clear", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Remove the environment's theme; clients keep what they have."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const paths = yield* resolveSettingsPaths(flags.baseDir);
      yield* writeDefaultTheme({ settingsPath: paths.settingsPath, themeId: "" });
      yield* Console.log(`Environment theme cleared in ${paths.settingsPath}.\n`);
    }),
  ),
);

const themeShowCommand = Command.make("show", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show the environment's theme and its published themes."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const paths = yield* resolveSettingsPaths(flags.baseDir);
      const { settings } = yield* readSettingsObject(paths.settingsPath);
      const defaultTheme =
        typeof settings.defaultTheme === "string" && settings.defaultTheme.length > 0
          ? settings.defaultTheme
          : null;

      const published = (yield* readPublishedThemes(paths.themesDir))
        .map((theme) => theme.id)
        .toSorted();

      yield* Console.log(
        defaultTheme === null
          ? "Environment theme: not set.\n"
          : `Environment theme: "${defaultTheme}".\n`,
      );
      yield* Console.log(
        published.length === 0
          ? `Published themes: none (publish into ${paths.themesDir}).\n`
          : `Published themes: ${published.join(", ")}.\n`,
      );
    }),
  ),
);

export const themeCommand = Command.make("theme").pipe(
  Command.withDescription("Inspect and set environment-wide theme defaults."),
  Command.withSubcommands([themeSetCommand, themeClearCommand, themeShowCommand]),
);
