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
  /** With `fromOffset`, a single line longer than this is still read whole. */
  readonly byteCap: number;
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
          const available = stat.size - start;
          let cap = input.byteCap;
          let read: Buffer;
          let lineEnd: number;
          // Defer partial lines; a line longer than the cap is read again with a larger one until it is whole.
          while (true) {
            const buffer = Buffer.alloc(Math.min(available, cap));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
            read = buffer.subarray(0, bytesRead);
            lineEnd = read.lastIndexOf(0x0a) + 1;
            if (lineEnd > 0 || cap >= available) break;
            cap *= 2;
          }
          return {
            contents: read.subarray(0, lineEnd).toString("utf8"),
            // Only the cap signals truncation; a half-written last line does not.
            truncated: available > cap,
            startOffset: start,
            endOffset: start + lineEnd,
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
