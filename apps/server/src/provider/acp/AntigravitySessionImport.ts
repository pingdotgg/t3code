import * as NodeSqlite from "node:sqlite";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";

const ANTIGRAVITY_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_DATABASE_SUFFIXES = [
  ".db",
  ".db-wal",
  ".db-shm",
  ".db-journal",
  ".meta",
] as const;
const TRANSCRIPT_FILE_NAMES = new Set(["transcript.jsonl", "transcript_full.jsonl"]);

export class AntigravitySessionImportError extends Schema.TaggedError<AntigravitySessionImportError>()(
  "AntigravitySessionImportError",
  {
    detail: Schema.String,
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.detail}: ${this.path}`;
  }
}

export type AntigravitySessionImportOutcome =
  | { readonly status: "copied" }
  | { readonly status: "refreshed" }
  | { readonly status: "existing" }
  | { readonly status: "missing-database" };

const lstatOptional = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(target).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none()),
    ),
  );
});

const existingCheckedPath = Effect.fnUntraced(function* (input: {
  readonly root: string;
  readonly segments: ReadonlyArray<string>;
  readonly kind: "file" | "directory";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = input.root;
  for (const [index, segment] of input.segments.entries()) {
    current = path.join(current, segment);
    const info = yield* lstatOptional(current);
    if (Option.isNone(info)) return Option.none<string>();
    if (info.value.type === "SymbolicLink") {
      return yield* new AntigravitySessionImportError({
        detail: "Refusing Antigravity session symbolic link",
        path: current,
      });
    }
    const isFinal = index === input.segments.length - 1;
    const expectedType = input.kind === "file" && isFinal ? "File" : "Directory";
    if (info.value.type !== expectedType) {
      return yield* new AntigravitySessionImportError({
        detail: `Expected an Antigravity session ${expectedType.toLowerCase()}`,
        path: current,
      });
    }
  }
  const canonical = yield* fs.realPath(current);
  if (canonical !== current) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity session path",
      path: current,
    });
  }
  return Option.some(current);
});

const ensureDirectoryPath = Effect.fnUntraced(function* (input: {
  readonly root: string;
  readonly segments: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = input.root;
  for (const segment of input.segments) {
    current = path.join(current, segment);
    const info = yield* lstatOptional(current);
    if (Option.isNone(info)) {
      yield* fs.makeDirectory(current, { mode: 0o700 }).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
      const created = yield* fs.lstat(current);
      if (created.type !== "Directory") {
        return yield* new AntigravitySessionImportError({
          detail: "Antigravity profile path is not a directory",
          path: current,
        });
      }
      continue;
    }
    if (info.value.type === "SymbolicLink") {
      return yield* new AntigravitySessionImportError({
        detail: "Refusing Antigravity profile symbolic link",
        path: current,
      });
    }
    if (info.value.type !== "Directory") {
      return yield* new AntigravitySessionImportError({
        detail: "Antigravity profile path is not a directory",
        path: current,
      });
    }
  }
  const canonical = yield* fs.realPath(current);
  if (canonical !== current) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity profile path",
      path: current,
    });
  }
  return current;
});

const resolveSourceStore = Effect.fnUntraced(function* (input: {
  readonly conversationId: string;
  readonly filePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!ANTIGRAVITY_SESSION_ID_PATTERN.test(input.conversationId)) {
    return yield* new AntigravitySessionImportError({
      detail: "Antigravity conversation id is not a UUID",
      path: input.filePath,
    });
  }
  const resolvedFilePath = path.resolve(input.filePath);
  const fileName = path.basename(resolvedFilePath);
  if (!TRANSCRIPT_FILE_NAMES.has(fileName)) {
    return yield* new AntigravitySessionImportError({
      detail: "Unexpected Antigravity transcript file",
      path: resolvedFilePath,
    });
  }
  const storeDirectory = path.dirname(
    path.dirname(path.dirname(path.dirname(path.dirname(resolvedFilePath)))),
  );
  const sourceConversationId = path.basename(
    path.dirname(path.dirname(path.dirname(resolvedFilePath))),
  );
  if (
    !ANTIGRAVITY_SESSION_ID_PATTERN.test(sourceConversationId) ||
    sourceConversationId.toLowerCase() !== input.conversationId.toLowerCase()
  ) {
    return yield* new AntigravitySessionImportError({
      detail: "Antigravity transcript path does not match its conversation id",
      path: resolvedFilePath,
    });
  }
  const expectedPath = path.join(
    storeDirectory,
    "brain",
    sourceConversationId,
    ".system_generated",
    "logs",
    fileName,
  );
  if (expectedPath !== resolvedFilePath) {
    return yield* new AntigravitySessionImportError({
      detail: "Antigravity transcript path does not match its conversation layout",
      path: resolvedFilePath,
    });
  }
  const storeInfo = yield* fs.lstat(storeDirectory);
  if (storeInfo.type !== "Directory") {
    return yield* new AntigravitySessionImportError({
      detail: "Antigravity session store is not a directory",
      path: storeDirectory,
    });
  }
  const canonicalStore = yield* fs.realPath(storeDirectory);
  if (canonicalStore !== storeDirectory) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity session store",
      path: storeDirectory,
    });
  }
  const transcript = yield* existingCheckedPath({
    root: canonicalStore,
    segments: ["brain", sourceConversationId, ".system_generated", "logs", fileName],
    kind: "file",
  });
  if (Option.isNone(transcript)) {
    return yield* new AntigravitySessionImportError({
      detail: "Antigravity transcript is missing from its session store",
      path: resolvedFilePath,
    });
  }
  return { storeDirectory: canonicalStore, conversationId: sourceConversationId };
});

// The installable destination paths that already exist, validated like the
// source paths. Annotations are left out: a refresh keeps them, and their
// presence alone still counts as an existing session below.
const destinationSessionPaths = Effect.fnUntraced(function* (
  profileRoot: string,
  conversationId: string,
) {
  const paths: Array<string> = [];
  for (const suffix of CONVERSATION_DATABASE_SUFFIXES) {
    const conversationFile = yield* existingCheckedPath({
      root: profileRoot,
      segments: ["antigravity-acp", "conversations", `${conversationId}${suffix}`],
      kind: "file",
    });
    if (Option.isSome(conversationFile)) paths.push(conversationFile.value);
  }
  const brainDirectory = yield* existingCheckedPath({
    root: profileRoot,
    segments: ["antigravity-acp", "brain", conversationId],
    kind: "directory",
  });
  if (Option.isSome(brainDirectory)) paths.push(brainDirectory.value);
  return paths;
});

const hasDestinationSession = Effect.fnUntraced(function* (
  profileRoot: string,
  conversationId: string,
) {
  if ((yield* destinationSessionPaths(profileRoot, conversationId)).length > 0) return true;
  const annotationFile = yield* existingCheckedPath({
    root: profileRoot,
    segments: ["antigravity-acp", "annotations", `${conversationId}.pbtxt`],
    kind: "file",
  });
  return Option.isSome(annotationFile);
});

const backupConversationDatabase = Effect.fnUntraced(function* (input: {
  readonly source: string;
  readonly destination: string;
}) {
  yield* Effect.tryPromise({
    try: async () => {
      const sourceDatabase = new NodeSqlite.DatabaseSync(input.source, { readOnly: true });
      try {
        sourceDatabase.exec("PRAGMA busy_timeout = 1000");
        await NodeSqlite.backup(sourceDatabase, input.destination);
      } finally {
        sourceDatabase.close();
      }
    },
    catch: (cause) =>
      new AntigravitySessionImportError({
        detail: "Could not back up the Antigravity conversation database",
        path: input.source,
        cause,
      }),
  });
});

const copyDirectoryWithoutSymlinks = Effect.fnUntraced(function* (input: {
  readonly source: string;
  readonly destination: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pending: Array<{ readonly source: string; readonly destination: string }> = [input];
  while (pending.length > 0) {
    const current = pending.pop()!;
    yield* fs.makeDirectory(current.destination, { mode: 0o700 });
    for (const entry of yield* fs.readDirectoryEntries(current.source)) {
      const from = path.join(current.source, entry.name);
      const to = path.join(current.destination, entry.name);
      const info = yield* fs.lstat(from);
      if (info.type === "SymbolicLink") {
        return yield* new AntigravitySessionImportError({
          detail: "Refusing Antigravity session symbolic link",
          path: from,
        });
      }
      if (info.type === "Directory") {
        pending.push({ source: from, destination: to });
      } else if (info.type === "File") {
        yield* fs.copyFile(from, to);
      } else {
        return yield* new AntigravitySessionImportError({
          detail: "Refusing unsupported Antigravity session entry",
          path: from,
        });
      }
    }
  }
});

export const importAntigravitySessionState = Effect.fn("importAntigravitySessionState")(
  function* (input: {
    readonly stateDir: string;
    readonly providerInstanceId: ProviderInstanceId;
    readonly conversationId: string;
    readonly sourceFilePath: string;
    readonly sourceFilePaths?: ReadonlyArray<string> | undefined;
    /**
     * Replace an existing destination snapshot with the source one. Only the
     * importer sets this, and only for a thread without runs whose imported
     * history is being refreshed, so native state that advanced through T3
     * turns is never overwritten.
     */
    readonly refreshExisting?: boolean | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!ANTIGRAVITY_SESSION_ID_PATTERN.test(input.conversationId)) {
      return yield* new AntigravitySessionImportError({
        detail: "Antigravity conversation id is not a UUID",
        path: input.sourceFilePath,
      });
    }

    let sourceStoreDirectory: string | undefined;
    let sourceConversationId: string | undefined;
    let sourceDatabasePath: string | undefined;
    for (const sourceFilePath of input.sourceFilePaths ?? [input.sourceFilePath]) {
      const source = yield* resolveSourceStore({
        conversationId: input.conversationId,
        filePath: sourceFilePath,
      }).pipe(Effect.option);
      if (Option.isNone(source)) continue;
      const database = yield* existingCheckedPath({
        root: source.value.storeDirectory,
        segments: ["conversations", `${source.value.conversationId}.db`],
        kind: "file",
      }).pipe(Effect.catch(() => Effect.succeed(Option.none<string>())));
      if (Option.isNone(database)) continue;
      sourceStoreDirectory = source.value.storeDirectory;
      sourceConversationId = source.value.conversationId;
      sourceDatabasePath = database.value;
      break;
    }
    if (
      sourceStoreDirectory === undefined ||
      sourceConversationId === undefined ||
      sourceDatabasePath === undefined
    ) {
      return { status: "missing-database" } satisfies AntigravitySessionImportOutcome;
    }
    for (const suffix of [".db-wal", ".db-shm", ".db-journal"] as const) {
      yield* existingCheckedPath({
        root: sourceStoreDirectory,
        segments: ["conversations", `${sourceConversationId}${suffix}`],
        kind: "file",
      });
    }
    const sourceMetadata = yield* existingCheckedPath({
      root: sourceStoreDirectory,
      segments: ["conversations", `${sourceConversationId}.meta`],
      kind: "file",
    });
    const sourceBrain = yield* existingCheckedPath({
      root: sourceStoreDirectory,
      segments: ["brain", sourceConversationId],
      kind: "directory",
    });

    const directories = yield* resolveAntigravityInstanceDirectories(
      input.stateDir,
      input.providerInstanceId,
    );
    const stateDirRoot = yield* fs.realPath(input.stateDir);
    const profileRelative = path.relative(
      path.resolve(input.stateDir),
      path.resolve(directories.profile),
    );
    if (
      profileRelative.length === 0 ||
      profileRelative.startsWith("..") ||
      path.isAbsolute(profileRelative)
    ) {
      return yield* new AntigravitySessionImportError({
        detail: "Antigravity profile directory escapes the state directory",
        path: directories.profile,
      });
    }
    const profileSegments = profileRelative.split(path.sep);
    if (
      profileSegments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
    ) {
      return yield* new AntigravitySessionImportError({
        detail: "Antigravity profile directory escapes the state directory",
        path: directories.profile,
      });
    }
    const profileRoot = yield* ensureDirectoryPath({
      root: stateDirRoot,
      segments: profileSegments,
    });
    const acpSegments = [...profileSegments, "antigravity-acp"];
    const acpDirectory = yield* ensureDirectoryPath({
      root: stateDirRoot,
      segments: acpSegments,
    });
    const conversationsDirectory = yield* ensureDirectoryPath({
      root: stateDirRoot,
      segments: [...acpSegments, "conversations"],
    });
    const brainDirectory = yield* ensureDirectoryPath({
      root: stateDirRoot,
      segments: [...acpSegments, "brain"],
    });
    if (
      input.refreshExisting !== true &&
      (yield* hasDestinationSession(profileRoot, input.conversationId))
    ) {
      return { status: "existing" } satisfies AntigravitySessionImportOutcome;
    }

    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const stagingDirectory = yield* fs.makeTempDirectoryScoped({
          directory: acpDirectory,
          prefix: `.import-${input.conversationId}-`,
        });
        const stagedConversationsDirectory = path.join(stagingDirectory, "conversations");
        yield* fs.makeDirectory(stagedConversationsDirectory, { recursive: true, mode: 0o700 });
        const stagedDatabase = path.join(
          stagedConversationsDirectory,
          `${input.conversationId}.db`,
        );
        yield* backupConversationDatabase({
          source: sourceDatabasePath,
          destination: stagedDatabase,
        });
        for (const suffix of [".db-wal", ".db-shm", ".db-journal"] as const) {
          yield* fs.remove(`${stagedDatabase}${suffix}`, { force: true });
        }
        let stagedMetadata: string | undefined;
        if (Option.isSome(sourceMetadata)) {
          stagedMetadata = path.join(stagedConversationsDirectory, `${input.conversationId}.meta`);
          yield* fs.copyFile(sourceMetadata.value, stagedMetadata);
        }
        let stagedBrain: string | undefined;
        if (Option.isSome(sourceBrain)) {
          yield* fs.makeDirectory(path.join(stagingDirectory, "brain"), {
            mode: 0o700,
          });
          stagedBrain = path.join(stagingDirectory, "brain", input.conversationId);
          yield* copyDirectoryWithoutSymlinks({
            source: sourceBrain.value,
            destination: stagedBrain,
          });
        }
        const existingPaths = yield* destinationSessionPaths(profileRoot, input.conversationId);
        if (
          input.refreshExisting !== true &&
          (existingPaths.length > 0 ||
            (yield* hasDestinationSession(profileRoot, input.conversationId)))
        ) {
          return { status: "existing" } satisfies AntigravitySessionImportOutcome;
        }

        const createdPaths: Array<string> = [];
        const movedPaths: Array<{ readonly from: string; readonly to: string }> = [];
        let installed = false;
        const finalDatabase = path.join(conversationsDirectory, `${input.conversationId}.db`);
        const finalMetadata =
          stagedMetadata === undefined
            ? undefined
            : path.join(conversationsDirectory, `${input.conversationId}.meta`);
        const finalBrain =
          stagedBrain === undefined ? undefined : path.join(brainDirectory, input.conversationId);
        // The previous snapshot lives outside the scoped staging
        // directory: if a rollback restore fails, the staging cleanup
        // must not recursively delete the only copy of the prior state.
        // This directory is created here and owned by this install, so
        // removing it below never touches pre-existing paths; it is
        // removed once the install succeeds or the rollback restores
        // every moved path, and preserved (named in the error) when a
        // restore fails.
        const previousDirectory =
          existingPaths.length === 0
            ? undefined
            : yield* fs.makeTempDirectory({
                directory: acpDirectory,
                prefix: `.import-previous-${input.conversationId}-`,
              });
        let preservePrevious = false;
        const removalFailures: Array<{ readonly path: string; readonly cause: unknown }> = [];
        const restoreFailures: Array<unknown> = [];
        let rollbackRan = false;
        let rollbackCompleted = false;
        const cleanupPrevious = Effect.suspend(() =>
          preservePrevious ||
          restoreFailures.length > 0 ||
          (rollbackRan && !rollbackCompleted && movedPaths.length > 0) ||
          previousDirectory === undefined
            ? Effect.void
            : fs
                .remove(previousDirectory, { recursive: true, force: true })
                .pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning(
                      "Could not remove the previous Antigravity session snapshot directory.",
                      { path: previousDirectory, cause },
                    ),
                  ),
                ),
        );
        // A successful install supersedes preserved snapshots from earlier
        // failed refreshes of this conversation, so remove those instead of
        // letting them accumulate. They are deliberately not removed before
        // or during an install: until a refresh succeeds, a preserved
        // directory may hold the only copy of paths that failed to restore.
        const cleanupOlderPreserved = Effect.gen(function* () {
          const prefix = `.import-previous-${input.conversationId}-`;
          const entries = yield* fs
            .readDirectory(acpDirectory)
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning(
                  "Could not list preserved Antigravity session snapshots for cleanup.",
                  { path: acpDirectory, cause },
                ).pipe(Effect.as([] as Array<string>)),
              ),
            );
          for (const entry of entries) {
            if (!entry.startsWith(prefix)) continue;
            const stale = path.join(acpDirectory, entry);
            if (stale === previousDirectory) continue;
            const info = yield* lstatOptional(stale).pipe(
              Effect.catch(() => Effect.succeed(Option.none())),
            );
            if (Option.isNone(info) || info.value.type !== "Directory") continue;
            yield* fs
              .remove(stale, { recursive: true, force: true })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning(
                    "Could not remove a superseded preserved Antigravity session snapshot.",
                    { path: stale, cause },
                  ),
                ),
              );
          }
        });
        // Mask interruption around each mutation together with recording what
        // it created or moved, so cleanup below always knows exactly which
        // paths this install owns. Recording a path before its mutation
        // succeeds could delete a pre-existing file instead.
        const install = Effect.uninterruptible(
          Effect.gen(function* () {
            for (const existingPath of existingPaths) {
              const previousPath = path.join(previousDirectory!, path.basename(existingPath));
              yield* fs.rename(existingPath, previousPath);
              movedPaths.push({ from: existingPath, to: previousPath });
            }
            yield* fs.link(stagedDatabase, finalDatabase);
            createdPaths.push(finalDatabase);
            if (stagedMetadata !== undefined && finalMetadata !== undefined) {
              yield* fs.link(stagedMetadata, finalMetadata);
              createdPaths.push(finalMetadata);
            }
            if (stagedBrain !== undefined && finalBrain !== undefined) {
              yield* fs.rename(stagedBrain, finalBrain);
              createdPaths.push(finalBrain);
            }
            installed = true;
          }),
        );
        // Exit-based rollback covers typed failures and interruption alike: a
        // partial install is removed and a refreshed snapshot is restored,
        // in the same order as before. Removal failures and restore
        // failures are tracked separately: only a restore that did not
        // complete preserves the previous snapshot and fails with a typed
        // error naming it, instead of silently losing it.
        const installExit = yield* install.pipe(
          Effect.onExit(() =>
            installed
              ? Effect.void
              : Effect.gen(function* () {
                  rollbackRan = true;
                  // Preserve from the start of the rollback and clear only
                  // once every restore is proven: a defect or interruption
                  // mid-rollback then cannot delete the preserved snapshot.
                  if (movedPaths.length > 0) preservePrevious = true;
                  for (const createdPath of createdPaths.toReversed()) {
                    yield* fs
                      .remove(createdPath, { recursive: true, force: true })
                      .pipe(
                        Effect.catch((cause) =>
                          Effect.sync(() => removalFailures.push({ path: createdPath, cause })),
                        ),
                      );
                  }
                  for (const movedPath of movedPaths.toReversed()) {
                    yield* fs.rename(movedPath.to, movedPath.from).pipe(
                      Effect.catch((cause) =>
                        Effect.sync(() => {
                          restoreFailures.push(cause);
                          preservePrevious = true;
                        }),
                      ),
                    );
                  }
                  if (restoreFailures.length === 0) preservePrevious = false;
                  rollbackCompleted = true;
                }),
          ),
          Effect.exit,
          // Runs on interruption too; preservePrevious (set by an
          // incomplete rollback above) keeps the prior snapshot in that case.
          Effect.ensuring(cleanupPrevious),
        );
        if (removalFailures.length > 0) {
          yield* Effect.logWarning(
            "Could not remove partially installed Antigravity session state during rollback.",
            {
              paths: removalFailures.map((failure) => failure.path),
              causes: removalFailures.map((failure) => failure.cause),
            },
          );
        }
        const restoreIncomplete =
          restoreFailures.length > 0 ||
          (rollbackRan && !rollbackCompleted && movedPaths.length > 0);
        if (restoreIncomplete && previousDirectory !== undefined) {
          const installErrors =
            installExit._tag === "Failure" ? Cause.prettyErrors(installExit.cause) : [];
          return yield* new AntigravitySessionImportError({
            detail:
              "Could not restore the previous Antigravity session state; " +
              "the previous snapshot is preserved",
            path: previousDirectory,
            cause: new AggregateError(
              [...installErrors, ...restoreFailures],
              "The Antigravity session install failed and restoring the previous snapshot did not complete.",
            ),
          }).pipe(Effect.ensuring(cleanupPrevious));
        }
        if (installExit._tag === "Failure") {
          return yield* Effect.failCause(installExit.cause).pipe(Effect.ensuring(cleanupPrevious));
        }
        yield* cleanupPrevious;
        yield* cleanupOlderPreserved;
        return {
          status: existingPaths.length > 0 ? "refreshed" : "copied",
        } satisfies AntigravitySessionImportOutcome;
      }),
    );
    return outcome;
  },
);
