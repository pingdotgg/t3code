import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  getProviderAttachmentLimitError,
  isProviderSendTurnSupportedImageMimeType,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  attachmentFileExtension,
  createDeterministicAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";

export const ANTIGRAVITY_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONVERSATION_DATABASE_SUFFIXES = [
  ".db",
  ".db-wal",
  ".db-shm",
  ".db-journal",
  ".meta",
] as const;
const TRANSCRIPT_FILE_NAMES = new Set(["transcript.jsonl", "transcript_full.jsonl"]);
const MAX_CHILD_CONVERSATIONS_PER_SESSION = 64;
const decodeChatAttachmentId = Schema.decodeOption(ChatAttachmentId);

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
  | { readonly status: "copied"; readonly copiedChildrenCount: number }
  | { readonly status: "existing"; readonly copiedChildrenCount: number }
  | { readonly status: "missing-database"; readonly copiedChildrenCount: number };

const sameNormalizedPath = (left: string, right: string) =>
  normalizeProjectPathForComparison(left) === normalizeProjectPathForComparison(right);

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
  if (!sameNormalizedPath(canonical, current)) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity session path",
      path: current,
    });
  }
  return Option.some(canonical);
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
  if (!sameNormalizedPath(canonical, current)) {
    return yield* new AntigravitySessionImportError({
      detail: "Refusing non-canonical Antigravity profile path",
      path: current,
    });
  }
  return canonical;
});

/** Resolves the canonical Antigravity store root from one of its transcript file paths. */
export const resolveAntigravitySourceStore = Effect.fnUntraced(function* (input: {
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
  if (!sameNormalizedPath(expectedPath, resolvedFilePath)) {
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
  if (!sameNormalizedPath(canonicalStore, storeDirectory)) {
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

const hasDestinationSession = Effect.fnUntraced(function* (
  profileRoot: string,
  conversationId: string,
) {
  for (const suffix of CONVERSATION_DATABASE_SUFFIXES) {
    const conversationFile = yield* existingCheckedPath({
      root: profileRoot,
      segments: ["antigravity-acp", "conversations", `${conversationId}${suffix}`],
      kind: "file",
    });
    if (Option.isSome(conversationFile)) return true;
  }
  const brainDirectory = yield* existingCheckedPath({
    root: profileRoot,
    segments: ["antigravity-acp", "brain", conversationId],
    kind: "directory",
  });
  if (Option.isSome(brainDirectory)) return true;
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

const copySingleConversationState = Effect.fnUntraced(function* (input: {
  readonly sourceStoreDirectory: string;
  readonly sourceConversationId: string;
  readonly destinationConversationId: string;
  readonly profileRoot: string;
  readonly acpDirectory: string;
  readonly conversationsDirectory: string;
  readonly brainDirectory: string;
  readonly annotationsDirectory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceDatabase = yield* existingCheckedPath({
    root: input.sourceStoreDirectory,
    segments: ["conversations", `${input.sourceConversationId}.db`],
    kind: "file",
  });
  if (Option.isNone(sourceDatabase)) {
    return "missing-database" as const;
  }
  for (const suffix of [".db-wal", ".db-shm", ".db-journal"] as const) {
    yield* existingCheckedPath({
      root: input.sourceStoreDirectory,
      segments: ["conversations", `${input.sourceConversationId}${suffix}`],
      kind: "file",
    });
  }
  const sourceMetadata = yield* existingCheckedPath({
    root: input.sourceStoreDirectory,
    segments: ["conversations", `${input.sourceConversationId}.meta`],
    kind: "file",
  });
  const sourceAnnotation = yield* existingCheckedPath({
    root: input.sourceStoreDirectory,
    segments: ["annotations", `${input.sourceConversationId}.pbtxt`],
    kind: "file",
  });
  const sourceBrain = yield* existingCheckedPath({
    root: input.sourceStoreDirectory,
    segments: ["brain", input.sourceConversationId],
    kind: "directory",
  });

  if (yield* hasDestinationSession(input.profileRoot, input.destinationConversationId)) {
    return "existing" as const;
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      // Keep staged paths short so SQLite stays below Windows MAX_PATH (260 chars).
      const stagingDirectory = yield* fs.makeTempDirectoryScoped({
        directory: input.acpDirectory,
        prefix: ".imp-",
      });
      const stagedDatabase = path.join(stagingDirectory, "s.db");
      yield* backupConversationDatabase({
        source: sourceDatabase.value,
        destination: stagedDatabase,
      });
      for (const suffix of [".db-wal", ".db-shm", ".db-journal"] as const) {
        yield* fs.remove(`${stagedDatabase}${suffix}`, { force: true });
      }
      let stagedMetadata: string | undefined;
      if (Option.isSome(sourceMetadata)) {
        stagedMetadata = path.join(stagingDirectory, "s.meta");
        yield* fs.copyFile(sourceMetadata.value, stagedMetadata);
      }
      let stagedAnnotation: string | undefined;
      if (Option.isSome(sourceAnnotation)) {
        stagedAnnotation = path.join(stagingDirectory, "s.pbtxt");
        yield* fs.copyFile(sourceAnnotation.value, stagedAnnotation);
      }
      let stagedBrain: string | undefined;
      if (Option.isSome(sourceBrain)) {
        stagedBrain = path.join(stagingDirectory, "b");
        yield* copyDirectoryWithoutSymlinks({
          source: sourceBrain.value,
          destination: stagedBrain,
        });
      }
      if (yield* hasDestinationSession(input.profileRoot, input.destinationConversationId)) {
        return "existing" as const;
      }

      const createdPaths: Array<string> = [];
      const finalDatabase = path.join(
        input.conversationsDirectory,
        `${input.destinationConversationId}.db`,
      );
      const finalMetadata =
        stagedMetadata === undefined
          ? undefined
          : path.join(input.conversationsDirectory, `${input.destinationConversationId}.meta`);
      const finalAnnotation =
        stagedAnnotation === undefined
          ? undefined
          : path.join(input.annotationsDirectory, `${input.destinationConversationId}.pbtxt`);
      const finalBrain =
        stagedBrain === undefined
          ? undefined
          : path.join(input.brainDirectory, input.destinationConversationId);

      yield* Effect.gen(function* () {
        yield* fs.link(stagedDatabase, finalDatabase);
        createdPaths.push(finalDatabase);
        if (stagedMetadata !== undefined && finalMetadata !== undefined) {
          yield* fs.link(stagedMetadata, finalMetadata);
          createdPaths.push(finalMetadata);
        }
        if (stagedAnnotation !== undefined && finalAnnotation !== undefined) {
          yield* fs.link(stagedAnnotation, finalAnnotation);
          createdPaths.push(finalAnnotation);
        }
        if (stagedBrain !== undefined && finalBrain !== undefined) {
          yield* fs.rename(stagedBrain, finalBrain);
          createdPaths.push(finalBrain);
        }
      }).pipe(
        Effect.tapError(() =>
          Effect.forEach(
            createdPaths,
            (createdPath) =>
              fs.remove(createdPath, { recursive: true, force: true }).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );
      return "copied" as const;
    }),
  );
});

/**
 * Copies the native Antigravity conversation database (WAL-safe SQLite backup), optional metadata
 * and annotations, `brain/<id>/` directory, and optional child subagent state into T3's per-instance
 * ACP profile without touching live source state or overwriting existing destination state.
 */
export const importAntigravitySessionState = Effect.fn("importAntigravitySessionState")(
  function* (input: {
    readonly stateDir: string;
    readonly providerInstanceId: ProviderInstanceId;
    readonly conversationId: string;
    readonly sourceFilePath: string;
    readonly sourceFilePaths?: ReadonlyArray<string> | undefined;
    readonly childConversationIds?: ReadonlyArray<string> | undefined;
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
    for (const sourceFilePath of input.sourceFilePaths ?? [input.sourceFilePath]) {
      const source = yield* resolveAntigravitySourceStore({
        conversationId: input.conversationId,
        filePath: sourceFilePath,
      }).pipe(Effect.option);
      if (Option.isNone(source)) continue;
      const database = yield* existingCheckedPath({
        root: source.value.storeDirectory,
        segments: ["conversations", `${source.value.conversationId}.db`],
        kind: "file",
      }).pipe(Effect.orElseSucceed(Option.none<string>));
      if (Option.isNone(database)) continue;
      sourceStoreDirectory = source.value.storeDirectory;
      sourceConversationId = source.value.conversationId;
      break;
    }
    if (sourceStoreDirectory === undefined || sourceConversationId === undefined) {
      return {
        status: "missing-database",
        copiedChildrenCount: 0,
      } satisfies AntigravitySessionImportOutcome;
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
    const annotationsDirectory = yield* ensureDirectoryPath({
      root: stateDirRoot,
      segments: [...acpSegments, "annotations"],
    });

    const status = yield* copySingleConversationState({
      sourceStoreDirectory,
      sourceConversationId,
      destinationConversationId: input.conversationId,
      profileRoot,
      acpDirectory,
      conversationsDirectory,
      brainDirectory,
      annotationsDirectory,
    });

    let copiedChildrenCount = 0;
    const uniqueChildren = Array.from(
      new Set(
        (input.childConversationIds ?? [])
          .filter(
            (childId) =>
              ANTIGRAVITY_SESSION_ID_PATTERN.test(childId) &&
              childId.toLowerCase() !== input.conversationId.toLowerCase(),
          )
          .slice(0, MAX_CHILD_CONVERSATIONS_PER_SESSION),
      ),
    );
    for (const childId of uniqueChildren) {
      const childOutcome = yield* copySingleConversationState({
        sourceStoreDirectory,
        sourceConversationId: childId,
        destinationConversationId: childId,
        profileRoot,
        acpDirectory,
        conversationsDirectory,
        brainDirectory,
        annotationsDirectory,
      }).pipe(Effect.orElseSucceed(() => "missing-database" as const));
      if (childOutcome === "copied") {
        copiedChildrenCount += 1;
      }
    }

    return { status, copiedChildrenCount } satisfies AntigravitySessionImportOutcome;
  },
);

export interface AntigravityTranscriptMediaRef {
  readonly mimeType: string;
  readonly uri: string;
}

function parseMediaFilePath(uri: string): string | null {
  const trimmed = uri.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.toLowerCase().startsWith("file://")) {
    try {
      return NodeURL.fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed;
}

function isInsideDirectory(parent: string, child: string, sep: string): boolean {
  const normalizedParent = normalizeProjectPathForComparison(parent).replace(/[\\/]+$/, "");
  const normalizedChild = normalizeProjectPathForComparison(child);
  const slash = sep === "\\" ? "\\" : "/";
  return (
    normalizedChild === normalizedParent ||
    normalizedChild.startsWith(`${normalizedParent}${slash}`)
  );
}

/**
 * Safely copies Antigravity message media files (`.user_uploaded` or `media_cas` inside the
 * canonical store directory) into T3's `attachmentsDir` with deterministic thread-scoped IDs.
 * Missing, symlinked, out-of-store, or over-limit media entries are skipped without failing import.
 */
export const importAntigravityMessageAttachments = Effect.fn("importAntigravityMessageAttachments")(
  function* (input: {
    readonly attachmentsDir: string;
    readonly threadId: string;
    readonly conversationId: string;
    readonly sourceFilePath: string;
    readonly messageIndex: number;
    readonly media: ReadonlyArray<AntigravityTranscriptMediaRef>;
  }) {
    if (input.media.length === 0) return [] as ReadonlyArray<ChatAttachment>;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sourceStore = yield* resolveAntigravitySourceStore({
      conversationId: input.conversationId,
      filePath: input.sourceFilePath,
    }).pipe(Effect.option);
    if (Option.isNone(sourceStore)) return [] as ReadonlyArray<ChatAttachment>;

    const allowedRoots = [
      path.join(sourceStore.value.storeDirectory, "brain", sourceStore.value.conversationId),
      path.join(sourceStore.value.storeDirectory, "media_cas"),
    ];
    yield* fs.makeDirectory(input.attachmentsDir, { recursive: true }).pipe(Effect.ignore);

    const imported: Array<ChatAttachment> = [];
    for (const [mediaIndex, ref] of input.media.entries()) {
      if (imported.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) break;
      const rawPath = parseMediaFilePath(ref.uri);
      if (rawPath === null || !path.isAbsolute(rawPath)) continue;
      const resolved = path.resolve(rawPath);
      if (!allowedRoots.some((root) => isInsideDirectory(root, resolved, path.sep))) continue;

      const info = yield* lstatOptional(resolved);
      if (Option.isNone(info) || info.value.type !== "File") continue;
      const canonical = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => ""));
      if (
        canonical.length === 0 ||
        !sameNormalizedPath(canonical, resolved) ||
        !allowedRoots.some((root) => isInsideDirectory(root, canonical, path.sep))
      ) {
        continue;
      }

      const sizeBytes = Number(info.value.size);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) continue;

      const mimeType = ref.mimeType.trim().toLowerCase() || "application/octet-stream";
      const fileName = (path.basename(canonical).trim() || `attachment-${mediaIndex + 1}`).slice(
        0,
        255,
      );
      const isImage = isProviderSendTurnSupportedImageMimeType(mimeType);
      const maxSize = isImage
        ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
        : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
      if (sizeBytes > maxSize) continue;

      const stableKey = `antigravity:${input.conversationId}:${input.messageIndex}:${mediaIndex}:${fileName}:${sizeBytes}`;
      const baseId = createDeterministicAttachmentId(input.threadId, stableKey);
      if (baseId === null) continue;

      const fileExtension = isImage ? "" : attachmentFileExtension(fileName);
      const extSuffix =
        !isImage && fileExtension.startsWith(".") ? `-${fileExtension.slice(1).toLowerCase()}` : "";
      const attachmentId = `${baseId}${extSuffix}`;
      const decodedId = decodeChatAttachmentId(attachmentId);
      if (Option.isNone(decodedId)) continue;

      const candidate: ChatAttachment = isImage
        ? {
            type: "image",
            id: decodedId.value,
            name: fileName,
            mimeType,
            sizeBytes,
          }
        : {
            type: "file",
            id: decodedId.value,
            name: fileName,
            mimeType,
            sizeBytes,
          };

      if (getProviderAttachmentLimitError([...imported, candidate]) !== undefined) {
        continue;
      }

      const destination = resolveAttachmentPath({
        attachmentsDir: input.attachmentsDir,
        attachment: candidate,
      });
      if (destination === null) continue;

      const alreadyExists = yield* fs.exists(destination).pipe(Effect.orElseSucceed(() => false));
      if (!alreadyExists) {
        const copied = yield* fs.copyFile(canonical, destination).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!copied) continue;
      }
      imported.push(candidate);
    }

    return imported;
  },
);
