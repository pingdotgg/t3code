import * as Deferred from "effect/Deferred";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

/** The SDK withholds stdout until tool results; tail task_started files for live output.
 * The private Claude layout can change; failures omit live output and retain the final result. */

const CLAUDE_TASK_OUTPUT_POLL_MS = 250;
/** Bound discovery when Claude never writes the file. */
const MAX_LOCATE_ATTEMPTS = 40;
const FALLBACK_ROOTS_TIMEOUT_MS = 2_000;
/** Each folder checked alone costs an event loop turn, and there is one folder per checkout. */
const PROJECT_SCAN_CONCURRENCY = 64;
/** Skip ahead of fast writers; only the tail is displayed. */
const MAX_READ_BYTES = 256 * 1024;

/** Claude Code's per-user temp root, or none when this host cannot tell where it is. */
export function claudeTaskOutputRoot(
  environment: Readonly<Record<string, string | undefined>> | undefined,
  path: Path.Path,
  cwd: string | null,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "win32") {
    // Windows has no uid, so the folder is a plain `claude`. The base is TEMP and nothing else:
    // Claude Code ignores TMP and TMPDIR there, and without TEMP it picks a default we cannot see.
    const base = environment?.CLAUDE_CODE_TMPDIR?.trim() || environment?.TEMP;
    return base ? path.resolve(cwd ?? ".", base, "claude") : undefined;
  }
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

const fileExists = Effect.fnUntraced(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
});

/** Searches every project folder under `root` for the one that holds `output`. */
const locate = Effect.fn("ClaudeTaskOutputTail.locate")(function* (root: string, output: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* fileSystem.readDirectoryEntries(root).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed(() => []),
  );
  const [projectDir] = yield* Effect.filter(
    projects.map((project) => path.join(root, project)),
    (candidate) => fileExists(path.join(candidate, output)),
    { concurrency: PROJECT_SCAN_CONCURRENCY },
  );
  return projectDir;
});

/** Complete stop on tool result or turn end, then await the effect; it performs a final read before returning. */
export const tailClaudeTaskOutput = Effect.fn("ClaudeTaskOutputTail.tail")(function* (input: {
  readonly root: string;
  /** The folder to look in first; set to where the file was when a search finds it elsewhere. */
  readonly projectDir: Ref.Ref<string>;
  /** Read only when the file is not under `root`. */
  readonly fallbackRoots: Effect.Effect<ReadonlyArray<string>>;
  readonly sessionId: string;
  readonly taskId: string;
  readonly stop: Deferred.Deferred<void>;
  readonly onChunk: (chunk: string) => Effect.Effect<void>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pause = Deferred.await(input.stop).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({
      duration: CLAUDE_TASK_OUTPUT_POLL_MS,
      orElse: () => Effect.succeed(false),
    }),
  );
  const output = path.join(input.sessionId, "tasks", `${input.taskId}.output`);
  let filePath = path.join(yield* Ref.get(input.projectDir), output);
  let found = yield* fileExists(filePath);
  if (!found) {
    // One search is enough: Claude creates the file before it announces the task.
    let projectDir = yield* locate(input.root, output);
    if (projectDir === undefined) {
      // Not raced with stop: the final read needs these roots. Bounded, since settling a command waits.
      const fallbackRoots = yield* input.fallbackRoots.pipe(
        Effect.timeoutOrElse({
          duration: FALLBACK_ROOTS_TIMEOUT_MS,
          orElse: () => Effect.succeed([]),
        }),
      );
      for (const root of new Set(fallbackRoots)) {
        if (root !== input.root) projectDir ??= yield* locate(root, output);
      }
    }
    if (projectDir !== undefined) {
      yield* Ref.set(input.projectDir, projectDir);
      filePath = path.join(projectDir, output);
      found = true;
    }
  }
  for (let attempt = 1; !found; attempt += 1) {
    if (attempt >= MAX_LOCATE_ATTEMPTS) return;
    const stopped = yield* pause;
    found = yield* fileExists(filePath);
    if (stopped && !found) return;
  }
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
      const bytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fileSystem.open(filePath, { flag: "r" });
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
          (skipped ? "\n" : "") + decoder.decode(bytes.value.subarray(first), { stream: true });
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
