// oxlint-disable effecttsgo/node-builtin-import -- the contained read needs an O_NONBLOCK file handle and lstat/realpath identity checks
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { OrchestrationWorkflowFileError } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";

export interface WorkflowFileIdentity {
  readonly dev: number;
  readonly ino: number;
}

function workflowFilesRoot(home: string, configDir?: string): string {
  return NodePath.join(configDir?.trim() || NodePath.join(home, ".claude"), "projects");
}

export const readContainedWorkflowFile = Effect.fn("orchestration.readContainedWorkflowFile", {
  attributes: routineSpan,
})(function* (input: {
  readonly path: string;
  readonly extension: string;
  readonly byteCap: number;
  readonly maxLineBytes?: number;
  readonly tail?: boolean;
  readonly configDir?: string;
  /** Reads complete lines from a byte offset; resets to zero after shrinkage or inode changes. */
  readonly fromOffset?: {
    readonly offset: number;
    readonly identity: WorkflowFileIdentity | null;
  };
}) {
  if (!NodePath.isAbsolute(input.path) || NodePath.extname(input.path) !== input.extension) {
    return yield* new OrchestrationWorkflowFileError({
      reason: "invalid-path",
      path: input.path,
    });
  }

  const home = yield* HostProcess.HomeDirectory;
  const root = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(workflowFilesRoot(home, input.configDir)),
    catch: (cause) =>
      new OrchestrationWorkflowFileError({
        reason: "root-unavailable",
        path: input.path,
        cause,
      }),
  });

  // Resolve the file itself; contained directories can still hold escaping symlinks.
  const resolved = yield* Effect.tryPromise({
    try: () => NodeFSP.realpath(input.path),
    catch: (cause) =>
      new OrchestrationWorkflowFileError({ reason: "not-found", path: input.path, cause }),
  });

  if (resolved !== root && !resolved.startsWith(`${root}${NodePath.sep}`)) {
    return yield* new OrchestrationWorkflowFileError({ reason: "outside-root", path: resolved });
  }
  if (NodePath.extname(resolved) !== input.extension) {
    return yield* new OrchestrationWorkflowFileError({
      reason: "wrong-extension",
      path: resolved,
    });
  }

  // Inode checks catch leaf swaps, not intermediate directory swaps; the 0700 ~/.claude root restricts those to our uid.
  const read = yield* Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(
        resolved,
        NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) {
          return { failure: "not-regular-file" as const };
        }
        const pathStat = await NodeFSP.lstat(resolved);
        if (stat.ino !== pathStat.ino || stat.dev !== pathStat.dev) {
          return { failure: "changed-during-read" as const };
        }
        const identity = { dev: stat.dev, ino: stat.ino };
        if (input.fromOffset !== undefined) {
          const previous = input.fromOffset.identity;
          const start =
            previous !== null &&
            previous.dev === identity.dev &&
            previous.ino === identity.ino &&
            input.fromOffset.offset <= stat.size
              ? input.fromOffset.offset
              : 0;
          if (start === stat.size) {
            return {
              contents: "",
              truncated: false,
              startOffset: start,
              endOffset: start,
              identity,
            };
          }
          const maxLineBytes = Math.max(input.byteCap, input.maxLineBytes ?? input.byteCap);
          const lead = start > 0 ? 1 : 0;
          const buffer = Buffer.alloc(lead + Math.min(stat.size - start, input.byteCap));
          const { bytesRead: rawRead } = await handle.read(buffer, 0, buffer.length, start - lead);
          if (rawRead <= lead) {
            return {
              contents: "",
              truncated: false,
              startOffset: start,
              endOffset: start,
              identity,
            };
          }
          const read = buffer.subarray(lead, rawRead);
          const bytesRead = read.length;
          // A cursor whose preceding byte is not LF sits inside a skipped over-cap line; discard through its LF.
          if (lead === 1 && buffer[0] !== 0x0a) {
            const firstNl = read.indexOf(0x0a);
            let discarded = firstNl !== -1 ? firstNl + 1 : bytesRead;
            let foundNewline = firstNl !== -1;
            while (!foundNewline && discarded < maxLineBytes && start + discarded < stat.size) {
              const nextLength = Math.min(
                input.byteCap,
                maxLineBytes - discarded,
                stat.size - (start + discarded),
              );
              const nextBuffer = Buffer.alloc(nextLength);
              const { bytesRead: nextRead } = await handle.read(
                nextBuffer,
                0,
                nextLength,
                start + discarded,
              );
              if (nextRead === 0) break;
              const nl = nextBuffer.subarray(0, nextRead).indexOf(0x0a);
              if (nl !== -1) {
                discarded += nl + 1;
                foundNewline = true;
                break;
              }
              discarded += nextRead;
            }
            return {
              contents: "",
              truncated: start + discarded < stat.size,
              startOffset: start,
              endOffset: start + discarded,
              identity,
            };
          }
          const lineEnd = read.lastIndexOf(0x0a) + 1;
          if (lineEnd > 0 || bytesRead < input.byteCap) {
            return {
              contents: read.subarray(0, lineEnd).toString("utf8"),
              // Only the cap signals truncation; a half-written last line does not.
              truncated: stat.size - start > input.byteCap,
              startOffset: start,
              endOffset: start + lineEnd,
              identity,
            };
          }
          // Continue past byteCap to finish a single long line (e.g. a base64 image tool result).
          const chunks: Array<Buffer> = [read];
          let totalRead = bytesRead;
          let foundNewline = false;
          while (totalRead < maxLineBytes && start + totalRead < stat.size) {
            const nextLength = Math.min(
              input.byteCap,
              maxLineBytes - totalRead,
              stat.size - (start + totalRead),
            );
            const nextBuffer = Buffer.alloc(nextLength);
            const { bytesRead: nextRead } = await handle.read(
              nextBuffer,
              0,
              nextLength,
              start + totalRead,
            );
            if (nextRead === 0) break;
            const slice = nextBuffer.subarray(0, nextRead);
            const nl = slice.indexOf(0x0a);
            if (nl !== -1) {
              chunks.push(slice.subarray(0, nl + 1));
              totalRead += nl + 1;
              foundNewline = true;
              break;
            }
            chunks.push(slice);
            totalRead += nextRead;
          }
          if (foundNewline) {
            return {
              contents: Buffer.concat(chunks, totalRead).toString("utf8"),
              truncated: start + totalRead < stat.size,
              startOffset: start,
              endOffset: start + totalRead,
              identity,
            };
          }
          // Defer incomplete lines below maxLineBytes; skip lines past maxLineBytes so the cursor can advance.
          const skipOverCap = totalRead === maxLineBytes;
          return {
            contents: "",
            truncated: skipOverCap && stat.size - start > totalRead,
            startOffset: start,
            endOffset: start + (skipOverCap ? totalRead : 0),
            identity,
          };
        }
        const buffer = Buffer.alloc(Math.min(stat.size, input.byteCap + (input.tail ? 1 : 0)));
        const truncated = stat.size > buffer.length;
        const offset = input.tail ? stat.size - buffer.length : 0;
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        const bytes = buffer.subarray(0, bytesRead);
        return {
          // A streaming decode holds back a character the head cap split instead of emitting U+FFFD.
          contents:
            truncated && !input.tail
              ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: true })
              : bytes.toString("utf8"),
          truncated,
          startOffset: offset,
          endOffset: offset + bytesRead,
          identity,
        };
      } finally {
        await handle.close();
      }
    },
    catch: (cause) =>
      new OrchestrationWorkflowFileError({ reason: "read-failed", path: resolved, cause }),
  });
  if ("failure" in read) {
    return yield* new OrchestrationWorkflowFileError({ reason: read.failure, path: resolved });
  }

  return {
    path: resolved,
    contents: read.contents,
    truncated: read.truncated,
    startOffset: read.startOffset,
    endOffset: read.endOffset,
    identity: read.identity,
  };
});
