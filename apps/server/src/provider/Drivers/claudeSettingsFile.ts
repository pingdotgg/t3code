import type { SettingSource } from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

// Reading a cloud-evicted or blocking file holds one of libuv's four default pool threads until
// the OS answers; no timeout or interruption frees it. Each path has at most one read in flight,
// and permits bound distinct stalled paths: two for launches and policy, one for optional
// discovery, so a stalled file elsewhere cannot starve a launch and a pool thread stays free.
const CLAUDE_SETTINGS_READ_TIMEOUT = "5 seconds";

interface ClaudeReadLane {
  readonly permits: Semaphore.Semaphore;
  readonly inFlight: Map<string, Deferred.Deferred<Exit.Exit<string, PlatformError.PlatformError>>>;
}

const makeReadLane = (permits: number): ClaudeReadLane => ({
  permits: Semaphore.makeUnsafe(permits),
  inFlight: new Map(),
});

const ClaudeRequiredReadLane = Context.Reference<ClaudeReadLane>(
  "t3/provider/ClaudeRequiredReadLane",
  { defaultValue: () => makeReadLane(2) },
);
const ClaudeOptionalReadLane = Context.Reference<ClaudeReadLane>(
  "t3/provider/ClaudeOptionalReadLane",
  { defaultValue: () => makeReadLane(1) },
);

export class ClaudeSettingsFileUnreadableError extends Schema.TaggedError<ClaudeSettingsFileUnreadableError>()(
  "ClaudeSettingsFileUnreadableError",
  {
    path: Schema.String,
    reason: Schema.Literals(["not-regular-file", "cloud-placeholder", "timeout"]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-regular-file":
        return "Claude settings path is not a regular file.";
      case "cloud-placeholder":
        return "Claude settings file is stored in the cloud and has not downloaded yet.";
      case "timeout":
        return "Timed out reading the Claude settings file.";
    }
  }
}

// macOS leaves an evicted iCloud / File Provider file as a dataless placeholder (size > 0, blocks === 0).
// stat() inspects metadata without triggering a download that blocks a libuv worker or the main thread.
function isCloudPlaceholder(
  platform: NodeJS.Platform,
  size: bigint,
  blocks: bigint | undefined,
): boolean {
  return platform === "darwin" && size > 0n && blocks === 0n;
}

// The read runs detached, so one the caller stopped waiting for keeps its permit until the OS call
// returns; later callers for the same path wait on that read instead of starting another.
// Untraced: called inside already-traced settings and skill discovery operations.
const inClaudeReadLane = Effect.fnUntraced(function* (
  lane: ClaudeReadLane,
  filePath: string,
  read: Effect.Effect<string, PlatformError.PlatformError>,
) {
  const created = yield* Deferred.make<Exit.Exit<string, PlatformError.PlatformError>>();
  let result = lane.inFlight.get(filePath);
  if (result === undefined) {
    result = created;
    lane.inFlight.set(filePath, created);
    yield* lane.permits
      .withPermits(1)(Effect.exit(read))
      .pipe(
        Effect.flatMap((exit) => Deferred.succeed(created, exit)),
        Effect.ensuring(Effect.sync(() => lane.inFlight.delete(filePath))),
        Effect.forkDetach,
      );
  }
  const exit = yield* Deferred.await(result).pipe(
    Effect.timeoutOption(CLAUDE_SETTINGS_READ_TIMEOUT),
  );
  if (Option.isNone(exit)) return Option.none<string>();
  return Option.some(yield* exit.value);
});

// Untraced: called inside already-traced settings and skill discovery operations.
const readThroughLane = Effect.fnUntraced(function* (
  filePath: string,
  lane: typeof ClaudeRequiredReadLane | typeof ClaudeOptionalReadLane,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const stat = yield* fileSystem.stat(filePath).pipe(
    Effect.map((info) => ({ exists: true as const, info })),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed({ exists: false as const }),
    ),
  );
  if (!stat.exists) {
    // ENOENT returns immediately without holding a pool thread; invoke readFileString so callers
    // receive the real PlatformError and test doubles wrapping readFileString still observe it.
    return yield* fileSystem.readFileString(filePath);
  }
  if (stat.info.type !== "File") {
    return yield* new ClaudeSettingsFileUnreadableError({
      path: filePath,
      reason: "not-regular-file",
    });
  }
  if (isCloudPlaceholder(platform, stat.info.size, Option.getOrUndefined(stat.info.blocks))) {
    return yield* new ClaudeSettingsFileUnreadableError({
      path: filePath,
      reason: "cloud-placeholder",
    });
  }
  const contents = yield* inClaudeReadLane(
    yield* lane,
    filePath,
    fileSystem.readFileString(filePath),
  );
  if (Option.isNone(contents)) {
    return yield* new ClaudeSettingsFileUnreadableError({
      path: filePath,
      reason: "timeout",
    });
  }
  return contents.value;
});

/** A file a launch or a permission policy depends on. */
export const readClaudeFileString = (filePath: string) =>
  readThroughLane(filePath, ClaudeRequiredReadLane);

/** A file discovery can do without; any failure reads as absent. */
// Untraced: called inside already-traced settings and skill discovery operations.
export const readOptionalClaudeFileString = Effect.fnUntraced(function* (filePath: string) {
  return yield* readThroughLane(filePath, ClaudeOptionalReadLane).pipe(
    Effect.tapError((error) =>
      error._tag === "ClaudeSettingsFileUnreadableError"
        ? Effect.logDebug("skipping unreadable claude file", {
            path: filePath,
            reason: error.reason,
          })
        : Effect.void,
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

/**
 * Drops SDK setting sources whose file cannot be read within the deadline, because the Claude
 * Agent SDK reads them synchronously on the main thread. A file read here is in the OS cache by
 * the time the SDK reads it again.
 */
// Untraced: called inside already-traced settings resolution operations.
export const readableClaudeSettingSources = Effect.fnUntraced(function* (input: {
  readonly cwd: string | null;
  readonly localDirectory?: string | null;
  readonly settingSources: ReadonlyArray<SettingSource>;
}) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const userConfigDir = environment.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  // The SDK resolves an omitted cwd to the process's own working directory.
  const cwd = input.cwd ?? path.resolve(".");
  const candidatePaths = (source: SettingSource): ReadonlyArray<string> => {
    switch (source) {
      case "user":
        return [path.join(userConfigDir, "settings.json")];
      case "project":
        return [path.join(cwd, ".claude", "settings.json")];
      case "local":
        return [
          path.join(cwd, ".claude", "settings.local.json"),
          ...(input.localDirectory && input.localDirectory !== cwd
            ? [path.join(input.localDirectory, ".claude", "settings.local.json")]
            : []),
        ];
    }
  };
  const readable: Array<SettingSource> = [];
  let blockedFile: Pick<ClaudeSettingsFileUnreadableError, "path" | "reason"> | undefined;
  for (const source of input.settingSources) {
    let blocked = false;
    for (const filePath of candidatePaths(source)) {
      const unreadable = yield* readClaudeFileString(filePath).pipe(
        Effect.as(undefined),
        Effect.catchTags({
          PlatformError: () => Effect.undefined,
          ClaudeSettingsFileUnreadableError: (error) => Effect.succeed(error),
        }),
      );
      if (unreadable !== undefined) {
        yield* Effect.logDebug("skipping unreadable claude sdk setting source", {
          source,
          path: filePath,
          reason: unreadable.reason,
        });
        blockedFile ??= { path: unreadable.path, reason: unreadable.reason };
        blocked = true;
        break;
      }
    }
    if (!blocked) readable.push(source);
  }
  return { readable, blockedFile };
});
