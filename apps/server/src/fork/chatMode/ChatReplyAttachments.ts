// @effect-diagnostics nodeBuiltinImport:off -- O_NOFOLLOW, O_NONBLOCK, fstat, and realpath confinement require Node fs APIs.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import {
  CHAT_REPLY_MAX_PATHS,
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatAttachment,
  type ThreadId,
} from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Mime from "effect/http/Mime";

import {
  attachmentFileExtension,
  createAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import { makeIsServerInternalPath } from "../../auth/serverInternalPaths.ts";
import * as ServerConfig from "../../config.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { isFilesystemRoot } from "../../worktreesDirectory.ts";

export class ChatReplyAttachmentError extends Schema.TaggedError<ChatReplyAttachmentError>()(
  "ChatReplyAttachmentError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface IngestedChatReplyAttachments {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly writtenPaths: ReadonlyArray<string>;
}

const MAX_ATTACHMENT_NAME_CHARS = 255;
const MAX_MIME_TYPE_CHARS = 100;
const READ_CHUNK_BYTES = 64 * 1024;
const HAS_NATIVE_O_NOFOLLOW =
  typeof NodeFS.constants.O_NOFOLLOW === "number" && NodeFS.constants.O_NOFOLLOW !== 0;
const HAS_NATIVE_O_DIRECTORY =
  typeof NodeFS.constants.O_DIRECTORY === "number" && NodeFS.constants.O_DIRECTORY !== 0;

interface AttachmentFsOps {
  readonly hasNoFollow: boolean;
  readonly open: (filePath: string, flags: number) => Promise<NodeFSP.FileHandle>;
  readonly lstat: (filePath: string) => Promise<NodeFS.Stats>;
  readonly realpath: (filePath: string) => Promise<string>;
  readonly readFdKernelPath: (fd: number) => Promise<string | null>;
}

const DEFAULT_FS_OPS: AttachmentFsOps = {
  hasNoFollow: HAS_NATIVE_O_NOFOLLOW,
  open: (filePath, flags) => NodeFSP.open(filePath, flags),
  lstat: (filePath) => NodeFSP.lstat(filePath),
  realpath: (filePath) => NodeFSP.realpath(filePath),
  readFdKernelPath: async (fd) => {
    try {
      const target = await NodeFSP.readlink(`/proc/self/fd/${fd}`);
      return target.startsWith("/") ? target : null;
    } catch {
      return null;
    }
  },
};

function fileOpenFlags(hasNoFollow: boolean): number {
  return (
    NodeFS.constants.O_RDONLY |
    (hasNoFollow ? (NodeFS.constants.O_NOFOLLOW ?? 0) : 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0)
  );
}

function longestMatchingRoot(
  path: Path.Path,
  candidate: string,
  allowedRoots: ReadonlyArray<string>,
): string | undefined {
  let matched: string | undefined;
  for (const root of allowedRoots) {
    if (
      isWithinRoot(path, candidate, root) &&
      (matched === undefined || root.length > matched.length)
    ) {
      matched = root;
    }
  }
  return matched;
}

function ancestorDirsWithinRoot(
  path: Path.Path,
  root: string,
  targetDir: string,
): ReadonlyArray<string> | null {
  const rel = path.relative(root, targetDir);
  if (rel === "") return [root];
  if (path.isAbsolute(rel)) return null;
  const segments = rel.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  const dirs: Array<string> = [root];
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    dirs.push(current);
  }
  return dirs;
}

async function snapshotAncestorsNoFollow(
  dirs: ReadonlyArray<string>,
  fsOps: AttachmentFsOps,
): Promise<ReadonlyArray<{ readonly dir: string; readonly dev: number; readonly ino: number }>> {
  const snapshots: Array<{ readonly dir: string; readonly dev: number; readonly ino: number }> = [];
  for (const dir of dirs) {
    if (fsOps.hasNoFollow && HAS_NATIVE_O_DIRECTORY) {
      const dirFlags =
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW;
      const dirHandle = await fsOps.open(dir, dirFlags);
      try {
        const stat = await dirHandle.stat();
        if (!stat.isDirectory()) {
          const error = new Error("Not a directory") as NodeJS.ErrnoException;
          error.code = "ENOTDIR";
          throw error;
        }
        snapshots.push({ dir, dev: stat.dev, ino: stat.ino });
      } finally {
        await dirHandle.close().catch(() => undefined);
      }
    } else {
      const stat = await fsOps.lstat(dir);
      if (stat.isSymbolicLink()) {
        const error = new Error("Symlink ancestor") as NodeJS.ErrnoException;
        error.code = "ELOOP";
        throw error;
      }
      if (!stat.isDirectory()) {
        const error = new Error("Not a directory") as NodeJS.ErrnoException;
        error.code = "ENOTDIR";
        throw error;
      }
      snapshots.push({ dir, dev: stat.dev, ino: stat.ino });
    }
  }
  return snapshots;
}

function fsErrorCode(cause: unknown): string | undefined {
  return cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;
}

function openFailureMessage(rawPath: string, cause: unknown): string {
  switch (fsErrorCode(cause)) {
    case "ELOOP":
      return `Attachment path '${rawPath}' cannot be a symlink.`;
    case "ENOENT":
    case "ENOTDIR":
      return `Attachment path '${rawPath}' was not found.`;
    case "EISDIR":
      return `Attachment path '${rawPath}' must be a regular file.`;
    case "EACCES":
    case "EPERM":
      return `Attachment path '${rawPath}' is not readable.`;
    default:
      return `Attachment path '${rawPath}' could not be opened.`;
  }
}

async function readBoundedFile(
  handle: NodeFSP.FileHandle,
  maxBytes: number,
): Promise<Uint8Array | "too_large"> {
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  while (true) {
    const remaining = maxBytes + 1 - total;
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return "too_large";
    chunks.push(buffer.subarray(0, bytesRead));
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function boundedFileName(baseName: string): string {
  const trimmed = baseName.trim();
  if (trimmed.length === 0) return "attachment";
  if (trimmed.length <= MAX_ATTACHMENT_NAME_CHARS) return trimmed;
  const dotIndex = trimmed.lastIndexOf(".");
  if (dotIndex > 0 && trimmed.length - dotIndex <= 16) {
    const ext = trimmed.slice(dotIndex);
    return `${trimmed.slice(0, MAX_ATTACHMENT_NAME_CHARS - ext.length)}${ext}`;
  }
  return trimmed.slice(0, MAX_ATTACHMENT_NAME_CHARS);
}

const canonicalRoot = (path: Path.Path, dir: string) =>
  Effect.promise(() => NodeFSP.realpath(path.resolve(dir)).catch(() => null)).pipe(
    Effect.map((resolved) =>
      resolved === null || isFilesystemRoot(resolved, path) ? null : resolved,
    ),
  );

interface StagedAttachment {
  readonly attachment: ChatAttachment;
  readonly bytes: Uint8Array;
}

export const ingestChatReplyAttachments = Effect.fn("ChatReplyAttachments.ingest")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string | undefined;
    readonly paths: ReadonlyArray<string>;
    readonly fsOps?: Partial<AttachmentFsOps>;
  }) {
    const fsOps: AttachmentFsOps =
      input.fsOps === undefined ? DEFAULT_FS_OPS : { ...DEFAULT_FS_OPS, ...input.fsOps };
    if (input.paths.length === 0) {
      return { attachments: [], writtenPaths: [] } satisfies IngestedChatReplyAttachments;
    }
    if (input.paths.length > CHAT_REPLY_MAX_PATHS) {
      return yield* new ChatReplyAttachmentError({
        message: `At most ${CHAT_REPLY_MAX_PATHS} attachment paths can be sent per reply.`,
      });
    }

    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const random = yield* SecureRandom.SecureRandom;
    const documents = yield* Effect.serviceOption(DocumentText.DocumentText);
    const isServerInternalPath = yield* makeIsServerInternalPath;

    const rootCandidates = [
      ...(input.workspaceRoot === undefined ? [] : [input.workspaceRoot]),
      "/tmp",
      NodeOS.tmpdir(),
    ];
    const resolvedRoots = yield* Effect.forEach(rootCandidates, (dir) => canonicalRoot(path, dir));
    const allowedRoots = Array.from(
      new Set(resolvedRoots.filter((root): root is string => root !== null)),
    );

    const staged = yield* Effect.forEach(
      input.paths,
      (rawPath) =>
        Effect.gen(function* () {
          if (rawPath.includes("\0")) {
            return yield* new ChatReplyAttachmentError({
              message: "Attachment path must not contain a NUL byte.",
            });
          }
          let candidatePath: string;
          if (path.isAbsolute(rawPath)) {
            candidatePath = path.resolve(rawPath);
          } else {
            if (input.workspaceRoot === undefined) {
              return yield* new ChatReplyAttachmentError({
                message: `Relative attachment path '${rawPath}' requires a thread workspace.`,
              });
            }
            candidatePath = path.resolve(input.workspaceRoot, rawPath);
          }

          if (!fsOps.hasNoFollow) {
            const preOpenStat = yield* Effect.tryPromise({
              try: () => fsOps.lstat(candidatePath),
              catch: (cause) =>
                new ChatReplyAttachmentError({
                  message: openFailureMessage(rawPath, cause),
                  cause,
                }),
            });
            if (preOpenStat.isSymbolicLink()) {
              return yield* new ChatReplyAttachmentError({
                message: `Attachment path '${rawPath}' cannot be a symlink.`,
              });
            }
          }

          const { canonicalPath, bytes } = yield* Effect.acquireUseRelease(
            Effect.tryPromise({
              try: () => fsOps.open(candidatePath, fileOpenFlags(fsOps.hasNoFollow)),
              catch: (cause) =>
                new ChatReplyAttachmentError({
                  message: openFailureMessage(rawPath, cause),
                  cause,
                }),
            }),
            (handle) =>
              Effect.gen(function* () {
                const fdStat = yield* Effect.tryPromise({
                  try: () => handle.stat(),
                  catch: (cause) =>
                    new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' could not be inspected.`,
                      cause,
                    }),
                });
                if (!fdStat.isFile()) {
                  return yield* new ChatReplyAttachmentError({
                    message: `Attachment path '${rawPath}' must be a regular file.`,
                  });
                }

                if (!fsOps.hasNoFollow) {
                  const postOpenCandidateStat = yield* Effect.tryPromise({
                    try: () => fsOps.lstat(candidatePath),
                    catch: (cause) =>
                      new ChatReplyAttachmentError({
                        message: `Attachment path '${rawPath}' could not be verified.`,
                        cause,
                      }),
                  });
                  if (postOpenCandidateStat.isSymbolicLink()) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' cannot be a symlink.`,
                    });
                  }
                }

                const fdKernelPath = yield* Effect.promise(() =>
                  fsOps.readFdKernelPath(handle.fd).catch(() => null),
                );
                let canonicalPath: string;

                if (fdKernelPath !== null) {
                  if (longestMatchingRoot(path, fdKernelPath, allowedRoots) === undefined) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' must be inside the thread workspace or /tmp.`,
                    });
                  }
                  if (yield* isServerInternalPath(fdKernelPath)) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' points to a protected server file.`,
                    });
                  }
                  const pathStat = yield* Effect.tryPromise({
                    try: () => fsOps.lstat(fdKernelPath),
                    catch: (cause) =>
                      new ChatReplyAttachmentError({
                        message: `Attachment path '${rawPath}' changed while opening.`,
                        cause,
                      }),
                  });
                  if (pathStat.isSymbolicLink()) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' cannot be a symlink.`,
                    });
                  }
                  if (
                    !pathStat.isFile() ||
                    pathStat.dev !== fdStat.dev ||
                    pathStat.ino !== fdStat.ino
                  ) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' changed while opening.`,
                    });
                  }
                  canonicalPath = fdKernelPath;
                } else {
                  canonicalPath = yield* Effect.tryPromise({
                    try: () => fsOps.realpath(candidatePath),
                    catch: (cause) =>
                      new ChatReplyAttachmentError({
                        message: `Attachment path '${rawPath}' could not be resolved.`,
                        cause,
                      }),
                  });

                  const matchedRoot = longestMatchingRoot(path, canonicalPath, allowedRoots);
                  if (matchedRoot === undefined) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' must be inside the thread workspace or /tmp.`,
                    });
                  }
                  if (yield* isServerInternalPath(canonicalPath)) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' points to a protected server file.`,
                    });
                  }

                  const canonicalDir = path.dirname(canonicalPath);
                  const ancestors = ancestorDirsWithinRoot(path, matchedRoot, canonicalDir);
                  if (ancestors === null) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' changed while opening.`,
                    });
                  }

                  const beforeAncestors = yield* Effect.tryPromise({
                    try: () => snapshotAncestorsNoFollow(ancestors, fsOps),
                    catch: (cause) =>
                      new ChatReplyAttachmentError({
                        message:
                          fsErrorCode(cause) === "ELOOP"
                            ? `Attachment path '${rawPath}' cannot traverse a symlink.`
                            : `Attachment path '${rawPath}' changed while opening.`,
                        cause,
                      }),
                  });

                  const pathStat = yield* Effect.tryPromise({
                    try: () => fsOps.lstat(canonicalPath),
                    catch: (cause) =>
                      new ChatReplyAttachmentError({
                        message: `Attachment path '${rawPath}' could not be verified.`,
                        cause,
                      }),
                  });
                  if (pathStat.isSymbolicLink()) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' cannot be a symlink.`,
                    });
                  }
                  if (
                    !pathStat.isFile() ||
                    pathStat.dev !== fdStat.dev ||
                    pathStat.ino !== fdStat.ino
                  ) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' changed while opening.`,
                    });
                  }

                  const afterAncestors = yield* Effect.tryPromise({
                    try: () => snapshotAncestorsNoFollow(ancestors, fsOps),
                    catch: (cause) =>
                      new ChatReplyAttachmentError({
                        message:
                          fsErrorCode(cause) === "ELOOP"
                            ? `Attachment path '${rawPath}' cannot traverse a symlink.`
                            : `Attachment path '${rawPath}' changed while opening.`,
                        cause,
                      }),
                  });
                  const dirRealPath = yield* Effect.tryPromise({
                    try: () => fsOps.realpath(canonicalDir),
                    catch: (cause) =>
                      new ChatReplyAttachmentError({
                        message: `Attachment path '${rawPath}' changed while opening.`,
                        cause,
                      }),
                  });
                  if (
                    dirRealPath !== canonicalDir ||
                    afterAncestors.length !== beforeAncestors.length ||
                    afterAncestors.some(
                      (entry, index) =>
                        entry.dev !== beforeAncestors[index]!.dev ||
                        entry.ino !== beforeAncestors[index]!.ino,
                    )
                  ) {
                    return yield* new ChatReplyAttachmentError({
                      message: `Attachment path '${rawPath}' changed while opening.`,
                    });
                  }
                }

                if (fdStat.size <= 0) {
                  return yield* new ChatReplyAttachmentError({
                    message: `Attachment '${path.basename(canonicalPath)}' is empty.`,
                  });
                }
                if (fdStat.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
                  return yield* new ChatReplyAttachmentError({
                    message: `Attachment '${path.basename(canonicalPath)}' exceeds the 50 MiB file limit.`,
                  });
                }

                const bytes = yield* Effect.tryPromise({
                  try: () => readBoundedFile(handle, PROVIDER_SEND_TURN_MAX_FILE_BYTES),
                  catch: (cause) =>
                    new ChatReplyAttachmentError({
                      message: `Attachment '${path.basename(canonicalPath)}' could not be read.`,
                      cause,
                    }),
                });
                if (bytes === "too_large") {
                  return yield* new ChatReplyAttachmentError({
                    message: `Attachment '${path.basename(canonicalPath)}' exceeds the 50 MiB file limit.`,
                  });
                }
                if (bytes.byteLength === 0) {
                  return yield* new ChatReplyAttachmentError({
                    message: `Attachment '${path.basename(canonicalPath)}' is empty.`,
                  });
                }
                return { canonicalPath, bytes };
              }),
            (handle) => Effect.promise(() => handle.close()).pipe(Effect.ignore),
          );

          const baseName = boundedFileName(path.basename(canonicalPath));
          const detectedImageMime = imageMimeTypeFromBytes(bytes);

          if (detectedImageMime !== null) {
            if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
              return yield* new ChatReplyAttachmentError({
                message: `Image '${baseName}' exceeds the 10 MiB image limit.`,
              });
            }
            const id = createAttachmentId(input.threadId);
            if (id === null) {
              return yield* new ChatReplyAttachmentError({
                message: "Failed to allocate attachment id for this thread.",
              });
            }
            const attachment: ChatAttachment = {
              type: "image",
              id: ChatAttachmentId.make(id),
              name: baseName,
              mimeType: detectedImageMime,
              sizeBytes: bytes.byteLength,
            };
            return { attachment, bytes } satisfies StagedAttachment;
          }

          const isSvg = /\.svg$/i.test(baseName);
          const mimeType = (
            isSvg
              ? "image/svg+xml"
              : Option.getOrElse(Mime.getType(baseName), () => "application/octet-stream")
          )
            .toLowerCase()
            .slice(0, MAX_MIME_TYPE_CHARS);
          const extension = attachmentFileExtension(baseName);
          const id = createAttachmentId(input.threadId, extension);
          if (id === null) {
            return yield* new ChatReplyAttachmentError({
              message: "Failed to allocate attachment id for this thread.",
            });
          }
          const attachment: ChatAttachment = {
            type: "file",
            id: ChatAttachmentId.make(id),
            name: baseName,
            mimeType,
            sizeBytes: bytes.byteLength,
          };
          return { attachment, bytes } satisfies StagedAttachment;
        }),
      { concurrency: 1 },
    );

    const limitError = getProviderAttachmentLimitError(staged.map((item) => item.attachment));
    if (limitError !== undefined) {
      return yield* new ChatReplyAttachmentError({ message: limitError });
    }

    const writtenPaths: Array<string> = [];
    yield* fileSystem.makeDirectory(serverConfig.attachmentsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ChatReplyAttachmentError({
            message: "Failed to prepare attachment storage.",
            cause,
          }),
      ),
    );

    yield* Effect.forEach(
      staged,
      (item) =>
        Effect.gen(function* () {
          const targetPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment: item.attachment,
          });
          if (targetPath === null) {
            return yield* new ChatReplyAttachmentError({
              message: `Failed to resolve storage path for attachment '${item.attachment.name}'.`,
            });
          }
          const partPath = `${targetPath}.${yield* random.uuidV4()}.part`;
          yield* Effect.gen(function* () {
            yield* fileSystem.writeFile(partPath, item.bytes);
            yield* fileSystem.rename(partPath, targetPath);
            writtenPaths.push(targetPath);
          }).pipe(
            Effect.onError(() => fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)),
            Effect.mapError(
              (cause) =>
                new ChatReplyAttachmentError({
                  message: `Failed to store attachment '${item.attachment.name}'.`,
                  cause,
                }),
            ),
            Effect.uninterruptible,
          );
          if (Option.isSome(documents)) {
            const extracted = yield* documents.value
              .ensure(targetPath)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (extracted !== undefined) {
              writtenPaths.push(extracted);
            }
          }
        }),
      { concurrency: 1, discard: true },
    ).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(writtenPaths)));

    return {
      attachments: staged.map((item) => item.attachment),
      writtenPaths,
    } satisfies IngestedChatReplyAttachments;
  },
);

export const releaseUnusedChatReplyAttachments = Effect.fn("ChatReplyAttachments.releaseUnused")(
  function* (writtenPaths: ReadonlyArray<string>, accepted: ReadonlyArray<ChatAttachment>) {
    if (writtenPaths.length === 0) return;
    const config = yield* ServerConfig.ServerConfig;
    const retained = new Set(
      accepted.flatMap((attachment) => {
        const target = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        });
        return target ? [target, `${target}.txt`] : [];
      }),
    );
    yield* AttachmentClaims.releaseClaimedAttachments(
      writtenPaths.filter((candidate) => !retained.has(candidate)),
    );
  },
);
