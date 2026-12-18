import * as Deferred from "effect/Deferred";
import { scanOsc94Progress } from "@t3tools/shared/commandProgress";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/** The SDK withholds stdout until tool results; tail task_started files for live output.
 * The private Claude layout can change; failures omit live output and retain the final result. */

export const CLAUDE_TASK_OUTPUT_POLL_MS = 250;
/** Background work runs unwatched for hours, and its progress shows at most once a second. */
export const CLAUDE_BACKGROUND_TASK_OUTPUT_POLL_MS = 1000;
/** Bound discovery when Claude never writes the file. */
const MAX_LOCATE_ATTEMPTS = 40;
/** Skip ahead of fast writers; only the tail is displayed. */
const MAX_READ_BYTES = 256 * 1024;
/** How far back skipped output is searched for the last OSC 9;4 progress report. */
const MAX_OSC94_SCAN_BYTES = 16 * MAX_READ_BYTES;
/** Longer than any OSC 9;4 report, so one that straddles the cut is still read whole. */
const OSC94_OVERLAP_BYTES = 32;

/** Claude Code's per-user temp root, or none where it has no uid (Windows). */
export function claudeTaskOutputRoot(
  environment: Readonly<Record<string, string | undefined>> | undefined,
  path: Path.Path,
  cwd: string | null,
  platform: NodeJS.Platform,
): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  // Claude Code's macOS build falls back to /tmp and ignores the TMPDIR that
  // launchd always sets. Its other builds use `os.tmpdir()`, which reads these
  // from the environment it was launched with. A relative value is relative
  // to Claude's working directory, not this server's.
  const fallback =
    platform === "darwin"
      ? "/tmp"
      : environment?.TMPDIR || environment?.TMP || environment?.TEMP || "/tmp";
  const base = environment?.CLAUDE_CODE_TMPDIR?.trim() || fallback;
  return path.resolve(cwd ?? ".", base, `claude-${uid}`);
}

const locate = Effect.fn("ClaudeTaskOutputTail.locate")(function* (input: {
  readonly root: string;
  readonly sessionId: string;
  readonly taskId: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* fileSystem.readDirectoryEntries(input.root).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed(() => []),
  );
  for (const project of projects) {
    const candidate = path.join(
      input.root,
      project,
      input.sessionId,
      "tasks",
      `${input.taskId}.output`,
    );
    if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      return Option.some(candidate);
    }
  }
  return Option.none<string>();
});

/** Complete stop on tool result or turn end, then await the effect; it performs a final read before returning. */
export const tailClaudeTaskOutput = Effect.fn("ClaudeTaskOutputTail.tail")(function* (input: {
  readonly root: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly stop: Deferred.Deferred<void>;
  readonly onChunk: (chunk: string) => Effect.Effect<void>;
  /** Read before each wait, so a command moved to the background can slow its tail. */
  readonly pollMs?: () => number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pause = Effect.suspend(() =>
    Deferred.await(input.stop).pipe(
      Effect.as(true),
      Effect.timeoutOrElse({
        duration: input.pollMs?.() ?? CLAUDE_TASK_OUTPUT_POLL_MS,
        orElse: () => Effect.succeed(false),
      }),
    ),
  );
  let file = Option.none<string>();
  for (let attempt = 0; ; attempt += 1) {
    file = yield* locate(input);
    if (Option.isSome(file) || attempt + 1 >= MAX_LOCATE_ATTEMPTS) break;
    // A task can write its file and finish within one wait; look once more before giving up.
    if (yield* pause) {
      file = yield* locate(input);
      break;
    }
  }
  if (Option.isNone(file)) return;
  const filePath = file.value;
  let decoder = new TextDecoder("utf-8", { fatal: false });
  let offset = 0;
  let last = yield* Deferred.isDone(input.stop);
  while (true) {
    const size = yield* fileSystem.stat(filePath).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => offset),
    );
    if (size < offset) {
      offset = 0;
      decoder = new TextDecoder("utf-8", { fatal: false });
    }
    if (size > offset) {
      const start = size - offset > MAX_READ_BYTES ? size - MAX_READ_BYTES : offset;
      let report = "";
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fileSystem.open(filePath, { flag: "r" });
          if (start > offset) {
            // The hub reads progress reports from the raw chunks, so keep the last skipped one.
            const latin1 = new TextDecoder("latin1");
            const end = Math.min(size, start + OSC94_OVERLAP_BYTES);
            let carry = "";
            let found: ReturnType<typeof scanOsc94Progress> = undefined;
            for (
              let at = Math.max(offset, start - MAX_OSC94_SCAN_BYTES);
              at < end;
              at += MAX_READ_BYTES
            ) {
              yield* handle.seek(BigInt(at), "start");
              const block = yield* handle.readAlloc(Math.min(MAX_READ_BYTES, end - at));
              if (Option.isNone(block)) break;
              const text = latin1.decode(block.value);
              found = scanOsc94Progress(text, carry) ?? found;
              carry = (carry + text).slice(-OSC94_OVERLAP_BYTES);
            }
            if (found !== undefined) report = `\u001b]9;4;${found.state};${found.percent}\u0007`;
          }
          yield* handle.seek(BigInt(start), "start");
          return yield* handle.readAlloc(size - start);
        }),
      ).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
      if (Option.isSome(bytes)) {
        // Skipped output must not splice two unrelated lines together.
        const skipped = start > offset;
        let first = 0;
        if (skipped) {
          // Reset partial UTF-8 bytes, and skip the rest of a code point the cut landed inside.
          decoder = new TextDecoder("utf-8", { fatal: false });
          while (((bytes.value[first] ?? 0) & 0xc0) === 0x80) first += 1;
        }
        offset = start + bytes.value.byteLength;
        const text =
          (skipped ? `${report}\n` : "") +
          decoder.decode(bytes.value.subarray(first), { stream: true });
        if (text.length > 0) yield* input.onChunk(text);
      }
    }
    if (last) {
      const rest = decoder.decode();
      if (rest.length > 0) yield* input.onChunk(rest);
      return;
    }
    last = yield* pause;
  }
});
