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
  /** Upper bound for a single line longer than `byteCap` when reading with `fromOffset`. */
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
          const remaining = stat.size - start;
          const maxLineBytes = Math.max(input.byteCap, input.maxLineBytes ?? input.byteCap);
          const buffer = Buffer.alloc(Math.min(remaining, input.byteCap));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
          const read = buffer.subarray(0, bytesRead);
          const lineEnd = read.lastIndexOf(0x0a) + 1;
          if (lineEnd > 0 || bytesRead < input.byteCap) {
            return {
              contents: read.subarray(0, lineEnd).toString("utf8"),
              // Only the cap signals truncation; a half-written last line does not.
              truncated: lineEnd > 0 && remaining > input.byteCap,
              startOffset: start,
              endOffset: start + lineEnd,
              identity,
            };
          }
          // A single line reached byteCap without a newline; read on until it ends, up to maxLineBytes.
          const chunks: Array<Buffer> = [read];
          let totalRead = bytesRead;
          let foundLineEnd = false;
          while (totalRead < maxLineBytes && totalRead < remaining) {
            const nextSize = Math.min(
              input.byteCap,
              maxLineBytes - totalRead,
              remaining - totalRead,
            );
            const nextBuffer = Buffer.alloc(nextSize);
            const next = await handle.read(nextBuffer, 0, nextBuffer.length, start + totalRead);
            if (next.bytesRead === 0) break;
            const slice = nextBuffer.subarray(0, next.bytesRead);
            const nl = slice.indexOf(0x0a);
            if (nl !== -1) {
              chunks.push(slice.subarray(0, nl + 1));
              totalRead += nl + 1;
              foundLineEnd = true;
              break;
            }
            chunks.push(slice);
            totalRead += next.bytesRead;
          }
          if (foundLineEnd) {
            return {
              contents: Buffer.concat(chunks, totalRead).toString("utf8"),
              truncated: start + totalRead < stat.size,
              startOffset: start,
              endOffset: start + totalRead,
              identity,
            };
          }
          // Defer half-written lines below maxLineBytes; skip lines past maxLineBytes to the next
          // newline (reusing one buffer) so the cursor advances without emitting a broken fragment.
          if (totalRead < maxLineBytes) {
            return {
              contents: "",
              truncated: false,
              startOffset: start,
              endOffset: start,
              identity,
            };
          }
          chunks.length = 0;
          const skipLimit = Math.min(remaining, maxLineBytes * 8);
          const scratch = Buffer.alloc(Math.min(input.byteCap, Math.max(0, skipLimit - totalRead)));
          while (totalRead < skipLimit && scratch.length > 0) {
            const next = await handle.read(
              scratch,
              0,
              Math.min(scratch.length, skipLimit - totalRead),
              start + totalRead,
            );
            if (next.bytesRead === 0) break;
            const nl = scratch.subarray(0, next.bytesRead).indexOf(0x0a);
            if (nl !== -1) {
              totalRead += nl + 1;
              break;
            }
            totalRead += next.bytesRead;
          }
          return {
            contents: "",
            truncated: start + totalRead < stat.size,
            startOffset: start,
            endOffset: start + totalRead,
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
