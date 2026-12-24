import * as NodeSqlite from "node:sqlite";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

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
const SessionMetadata = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSessionMetadata = Schema.decodeUnknownOption(SessionMetadata);
const encodeSessionMetadata = Schema.encodeSync(SessionMetadata);
// Bounds on one native-state copy (database, metadata, brain together).
// Over-budget state is refused permanently; history still imports.
export const ANTIGRAVITY_NATIVE_COPY_MAX_BYTES = 512 * 1024 * 1024;
const MAX_NATIVE_COPY_FILE_BYTES = 256 * 1024 * 1024;
const MAX_NATIVE_COPY_ENTRIES = 10_000;
const MAX_NATIVE_COPY_DEPTH = 32;

interface NativeCopyBudget {
  bytesRemaining: number;
  entriesRemaining: number;
}

const chargeNativeCopy = (
  budget: NativeCopyBudget,
  input: { readonly bytes: number; readonly entries?: number; readonly path: string },
) => {
  budget.bytesRemaining -= input.bytes;
  budget.entriesRemaining -= input.entries ?? 0;
  if (input.bytes > MAX_NATIVE_COPY_FILE_BYTES || budget.bytesRemaining < 0) {
    return Effect.fail(
      new AntigravitySessionImportError({
        detail: "Antigravity session state exceeds the native copy size budget",
        path: input.path,
        retryable: false,
      }),
    );
  }
  if (budget.entriesRemaining < 0) {
    return Effect.fail(
      new AntigravitySessionImportError({
        detail: "Antigravity session state exceeds the native copy entry budget",
        path: input.path,
        retryable: false,
      }),
    );
  }
  return Effect.void;
};

export class AntigravitySessionImportError extends Schema.TaggedError<AntigravitySessionImportError>()(
  "AntigravitySessionImportError",
  {
    detail: Schema.String,
    path: Schema.String,
    /** True: leave unrecorded and retry later. False: deterministic refusal. */
    retryable: Schema.Boolean,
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
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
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
        retryable: false,
      });
    }
    const isFinal = index === input.segments.length - 1;
    const expectedType = input.kind === "file" && isFinal ? "File" : "Directory";
    if (info.value.type !== expectedType) {
      return yield* new AntigravitySessionImportError({
        detail: `Expected an Antigravity session ${expectedType.toLowerCase()}`,
        path: current,
        retryable: false,
      });
    }
  }
  const canonical = yield* fs.realPath(current);
  if (canonical !== current) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity session path",
      path: current,
      retryable: false,
    });
  }
  return Option.some(current);
});

// POSIX modes only; Windows ACLs are left to the profile defaults.
const chmodPrivate = Effect.fn("AntigravitySessionImport.chmodPrivate")(function* (
  target: string,
  mode: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (path.sep === "\\") return;
  const info = yield* fs.lstat(target);
  if ((info.mode & 0o777) !== mode) yield* fs.chmod(target, mode);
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
          retryable: false,
        });
      }
      yield* chmodPrivate(current, 0o700);
      continue;
    }
    if (info.value.type === "SymbolicLink") {
      return yield* new AntigravitySessionImportError({
        detail: "Refusing Antigravity profile symbolic link",
        path: current,
        retryable: false,
      });
    }
    if (info.value.type !== "Directory") {
      return yield* new AntigravitySessionImportError({
        detail: "Antigravity profile path is not a directory",
        path: current,
        retryable: false,
      });
    }
    // mkdir mode leaves existing directories unchanged; tighten them too.
    yield* chmodPrivate(current, 0o700);
  }
  const canonical = yield* fs.realPath(current);
  if (canonical !== current) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity profile path",
      path: current,
      retryable: false,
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
      retryable: false,
    });
  }
  const resolvedFilePath = path.resolve(input.filePath);
  const fileName = path.basename(resolvedFilePath);
  if (!TRANSCRIPT_FILE_NAMES.has(fileName)) {
    return yield* new AntigravitySessionImportError({
      detail: "Unexpected Antigravity transcript file",
      path: resolvedFilePath,
      retryable: false,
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
      retryable: false,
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
      retryable: false,
    });
  }
  const storeInfo = yield* fs.lstat(storeDirectory);
  if (storeInfo.type !== "Directory") {
    return yield* new AntigravitySessionImportError({
      detail: "Antigravity session store is not a directory",
      path: storeDirectory,
      retryable: false,
    });
  }
  const canonicalStore = yield* fs.realPath(storeDirectory);
  if (canonicalStore !== storeDirectory) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity session store",
      path: storeDirectory,
      retryable: false,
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
      retryable: false,
    });
  }
  return { storeDirectory: canonicalStore, conversationId: sourceConversationId };
});

// The installable destination paths that already exist, validated like the
// source paths. Annotations are left out: a refresh keeps them, and their
// presence alone is only a partial session (see below).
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

// Resumable = database present, plus brain when the source has one.
// Anything less is partial and a copy must complete it. `.meta` is not
// required: newer runtimes write none and use database workspace URIs.
const hasCompleteDestinationSession = Effect.fn(
  "AntigravitySessionImport.hasCompleteDestinationSession",
)(function* (input: {
  readonly profileRoot: string;
  readonly conversationId: string;
  readonly sourceHasBrain: boolean;
}) {
  const database = yield* existingCheckedPath({
    root: input.profileRoot,
    segments: ["antigravity-acp", "conversations", `${input.conversationId}.db`],
    kind: "file",
  });
  if (Option.isNone(database)) return false;
  if (!input.sourceHasBrain) return true;
  const brain = yield* existingCheckedPath({
    root: input.profileRoot,
    segments: ["antigravity-acp", "brain", input.conversationId],
    kind: "directory",
  });
  return Option.isSome(brain);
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
        retryable: true,
        cause,
      }),
  });
});

const copyDirectoryWithoutSymlinks = Effect.fnUntraced(function* (input: {
  readonly source: string;
  readonly destination: string;
  readonly budget: NativeCopyBudget;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pending: Array<{
    readonly source: string;
    readonly destination: string;
    readonly depth: number;
  }> = [{ ...input, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.depth > MAX_NATIVE_COPY_DEPTH) {
      return yield* new AntigravitySessionImportError({
        detail: "Antigravity session state exceeds the native copy depth budget",
        path: current.source,
        retryable: false,
      });
    }
    yield* chargeNativeCopy(input.budget, { bytes: 0, entries: 1, path: current.source });
    yield* fs.makeDirectory(current.destination, { mode: 0o700 });
    yield* chmodPrivate(current.destination, 0o700);
    for (const entry of yield* fs.readDirectoryEntries(current.source)) {
      const from = path.join(current.source, entry.name);
      const to = path.join(current.destination, entry.name);
      const info = yield* fs.lstat(from);
      if (info.type === "SymbolicLink") {
        return yield* new AntigravitySessionImportError({
          detail: "Refusing Antigravity session symbolic link",
          path: from,
          retryable: false,
        });
      }
      if (info.type === "Directory") {
        pending.push({ source: from, destination: to, depth: current.depth + 1 });
      } else if (info.type === "File") {
        // Charge the source size before copying, so an over-budget tree
        // aborts into the staging cleanup instead of filling the profile.
        yield* chargeNativeCopy(input.budget, {
          bytes: Number(info.size),
          entries: 1,
          path: from,
        });
        yield* fs.copyFile(from, to);
        yield* chmodPrivate(to, 0o600);
      } else {
        return yield* new AntigravitySessionImportError({
          detail: "Refusing unsupported Antigravity session entry",
          path: from,
          retryable: false,
        });
      }
    }
  }
});

const importAntigravitySessionStateUnlocked = Effect.fn("importAntigravitySessionState")(
  function* (input: {
    readonly stateDir: string;
    readonly providerInstanceId: ProviderInstanceId;
    readonly conversationId: string;
    readonly sourceFilePath: string;
    readonly sourceFilePaths?: ReadonlyArray<string> | undefined;
    /** Resume workspace; the staged `.meta` cwd is rewritten to it. */
    readonly destinationCwd?: string | undefined;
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
        retryable: false,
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
      }).pipe(Effect.orElseSucceed(() => Option.none<string>()));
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
    // Charge the database (with its WAL, which the backup folds in) and the
    // metadata against the copy budget before staging anything; the brain
    // tree is charged entry by entry while it copies.
    const budget: NativeCopyBudget = {
      bytesRemaining: ANTIGRAVITY_NATIVE_COPY_MAX_BYTES,
      entriesRemaining: MAX_NATIVE_COPY_ENTRIES,
    };
    let databaseBytes = Number((yield* fs.lstat(sourceDatabasePath)).size);
    for (const suffix of [".db-wal", ".db-journal"] as const) {
      const sidecar = yield* lstatOptional(
        path.join(sourceStoreDirectory, "conversations", `${sourceConversationId}${suffix}`),
      );
      if (Option.isSome(sidecar)) databaseBytes += Number(sidecar.value.size);
    }
    yield* chargeNativeCopy(budget, { bytes: databaseBytes, entries: 1, path: sourceDatabasePath });
    if (Option.isSome(sourceMetadata)) {
      yield* chargeNativeCopy(budget, {
        bytes: Number((yield* fs.lstat(sourceMetadata.value)).size),
        entries: 1,
        path: sourceMetadata.value,
      });
    }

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
        retryable: false,
      });
    }
    const profileSegments = profileRelative.split(path.sep);
    if (
      profileSegments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
    ) {
      return yield* new AntigravitySessionImportError({
        detail: "Antigravity profile directory escapes the state directory",
        path: directories.profile,
        retryable: false,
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
      (yield* hasCompleteDestinationSession({
        profileRoot,
        conversationId: input.conversationId,
        sourceHasBrain: Option.isSome(sourceBrain),
      }))
    ) {
      return { status: "existing" } satisfies AntigravitySessionImportOutcome;
    }

    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const stagingDirectory = yield* fs.makeTempDirectoryScoped({
          directory: acpDirectory,
          prefix: `.import-${input.conversationId}-`,
        });
        yield* chmodPrivate(stagingDirectory, 0o700);
        const stagedConversationsDirectory = path.join(stagingDirectory, "conversations");
        yield* fs.makeDirectory(stagedConversationsDirectory, { recursive: true, mode: 0o700 });
        yield* chmodPrivate(stagedConversationsDirectory, 0o700);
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
        // The backup can outgrow the charged source size (a WAL checkpoint
        // rewrites pages); refuse an over-budget result before installing.
        if (Number((yield* fs.lstat(stagedDatabase)).size) > ANTIGRAVITY_NATIVE_COPY_MAX_BYTES) {
          return yield* new AntigravitySessionImportError({
            detail: "Antigravity session state exceeds the native copy size budget",
            path: sourceDatabasePath,
            retryable: false,
          });
        }
        yield* chmodPrivate(stagedDatabase, 0o600);
        let stagedMetadata: string | undefined;
        if (Option.isSome(sourceMetadata)) {
          const target = path.join(stagedConversationsDirectory, `${input.conversationId}.meta`);
          if (input.destinationCwd === undefined) {
            yield* fs.copyFile(sourceMetadata.value, target);
            stagedMetadata = target;
          } else {
            // Rewrite the recorded cwd to the destination workspace,
            // keeping any other fields. A sidecar that is not a JSON
            // object cannot be matched on resume anyway, so drop it and
            // let the database workspace URIs decide instead.
            const parsed = decodeSessionMetadata(yield* fs.readFileString(sourceMetadata.value));
            if (Option.isSome(parsed)) {
              yield* fs.writeFileString(
                target,
                encodeSessionMetadata({ ...parsed.value, cwd: input.destinationCwd }),
              );
              stagedMetadata = target;
            }
          }
          if (stagedMetadata !== undefined) yield* chmodPrivate(stagedMetadata, 0o600);
        }
        let stagedBrain: string | undefined;
        if (Option.isSome(sourceBrain)) {
          yield* fs.makeDirectory(path.join(stagingDirectory, "brain"), {
            mode: 0o700,
          });
          yield* chmodPrivate(path.join(stagingDirectory, "brain"), 0o700);
          stagedBrain = path.join(stagingDirectory, "brain", input.conversationId);
          yield* copyDirectoryWithoutSymlinks({
            source: sourceBrain.value,
            destination: stagedBrain,
            budget,
          });
        }
        const existingPaths = yield* destinationSessionPaths(profileRoot, input.conversationId);
        // Recheck after staging: a complete snapshot that appeared while
        // copying wins; a partial one is completed by this install, which
        // moves its artifacts aside with the rest of the previous state.
        if (
          input.refreshExisting !== true &&
          (yield* hasCompleteDestinationSession({
            profileRoot,
            conversationId: input.conversationId,
            sourceHasBrain: Option.isSome(sourceBrain),
          }))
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
        // Previous snapshot lives outside staging: a failed restore must
        // not let staging cleanup delete the only copy of prior state.
        const previousDirectory =
          existingPaths.length === 0
            ? undefined
            : yield* fs.makeTempDirectory({
                directory: acpDirectory,
                prefix: `.import-previous-${input.conversationId}-`,
              });
        if (previousDirectory !== undefined) yield* chmodPrivate(previousDirectory, 0o700);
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
        // Success supersedes preserved snapshots from earlier failed
        // refreshes; only remove them now, never before/during install.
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
              Effect.orElseSucceed(() => Option.none()),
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
        // Record each mutation after it succeeds, uninterruptibly, so
        // cleanup knows exactly which paths this install owns.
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
        // Exit-based rollback: remove partial installs, restore the
        // previous snapshot; only an incomplete restore preserves it.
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
            retryable: true,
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

type AntigravitySessionImportInput = Parameters<typeof importAntigravitySessionStateUnlocked>[0];

// Keyed lock: concurrent imports of one conversation serialize;
// different conversations still copy in parallel.
const nativeCopyLocks = new Map<
  string,
  { readonly semaphore: Semaphore.Semaphore; users: number }
>();

export const importAntigravitySessionState = (input: AntigravitySessionImportInput) => {
  const key = `${input.stateDir}\0${input.providerInstanceId}\0${input.conversationId.toLowerCase()}`;
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      let entry = nativeCopyLocks.get(key);
      if (entry === undefined) {
        entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 };
        nativeCopyLocks.set(key, entry);
      }
      entry.users += 1;
      return entry;
    }),
    (entry) =>
      entry.semaphore.withPermits(1)(
        importAntigravitySessionStateUnlocked(input).pipe(
          // Filesystem failures are transient or fixable: typed, retryable.
          Effect.catchIf(PlatformError.isPlatformError, (cause) =>
            Effect.fail(
              new AntigravitySessionImportError({
                detail: "Could not copy the Antigravity session state",
                path:
                  cause.reason._tag !== "BadArgument" &&
                  typeof cause.reason.pathOrDescriptor === "string"
                    ? cause.reason.pathOrDescriptor
                    : input.sourceFilePath,
                retryable: true,
                cause,
              }),
            ),
          ),
        ),
      ),
    (entry) =>
      Effect.sync(() => {
        entry.users -= 1;
        if (entry.users === 0 && nativeCopyLocks.get(key) === entry) {
          nativeCopyLocks.delete(key);
        }
      }),
  );
};
