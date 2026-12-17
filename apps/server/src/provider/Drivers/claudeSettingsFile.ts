import type { SettingSource } from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

// Reading a cloud-evicted or blocking file holds one of libuv's four default pool threads until
// the OS answers; no timeout or interruption frees it. One lane leaves three threads free.
const CLAUDE_SETTINGS_READ_LANES = 1;
const CLAUDE_SETTINGS_READ_TIMEOUT = "5 seconds";

const ClaudeSettingsReadLanes = Context.Reference<Semaphore.Semaphore>(
  "t3/provider/ClaudeSettingsReadLanes",
  { defaultValue: () => Semaphore.makeUnsafe(CLAUDE_SETTINGS_READ_LANES) },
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

// The read runs detached, so one the caller stopped waiting for keeps its lane until the OS call returns.
// Untraced: called inside already-traced settings and skill discovery operations.
const inClaudeReadLane = Effect.fnUntraced(function* <A, E, R>(read: Effect.Effect<A, E, R>) {
  const readLanes = yield* ClaudeSettingsReadLanes;
  return yield* Effect.uninterruptibleMask((restore) =>
    restore(readLanes.take(1)).pipe(
      Effect.andThen(Effect.forkDetach(Effect.ensuring(Effect.exit(read), readLanes.release(1)))),
      Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
    ),
  ).pipe(
    Effect.timeoutOption(CLAUDE_SETTINGS_READ_TIMEOUT),
    Effect.flatMap((exit) =>
      Option.isNone(exit) ? Effect.succeed(Option.none<A>()) : Effect.asSome(exit.value),
    ),
  );
});

// Untraced: called inside already-traced settings and skill discovery operations.
const inspectClaudeFile = Effect.fnUntraced(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const info = yield* fileSystem.stat(filePath).pipe(Effect.option);
  if (Option.isNone(info)) return undefined;
  if (info.value.type !== "File") return "not-regular-file" as const;
  if (isCloudPlaceholder(platform, info.value.size, Option.getOrUndefined(info.value.blocks))) {
    return "cloud-placeholder" as const;
  }
  return undefined;
});

// Untraced: called inside already-traced settings and skill discovery operations.
export const readClaudeFileString = Effect.fnUntraced(function* (filePath: string) {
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
  const contents = yield* inClaudeReadLane(fileSystem.readFileString(filePath));
  if (Option.isNone(contents)) {
    return yield* new ClaudeSettingsFileUnreadableError({
      path: filePath,
      reason: "timeout",
    });
  }
  return contents.value;
});

// Untraced: called inside already-traced settings and skill discovery operations.
export const readOptionalClaudeFileString = Effect.fnUntraced(function* (filePath: string) {
  return yield* readClaudeFileString(filePath).pipe(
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
 * Drops SDK setting sources whose backing file is a non-regular file or macOS cloud placeholder,
 * because the Claude Agent SDK reads them synchronously on the main thread.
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
  let blockedFile:
    | { readonly path: string; readonly reason: "not-regular-file" | "cloud-placeholder" }
    | undefined;
  for (const source of input.settingSources) {
    let blocked = false;
    for (const filePath of candidatePaths(source)) {
      const reason = yield* inspectClaudeFile(filePath);
      if (reason !== undefined) {
        yield* Effect.logDebug("skipping unreadable claude sdk setting source", {
          source,
          path: filePath,
          reason,
        });
        blockedFile ??= { path: filePath, reason };
        blocked = true;
        break;
      }
    }
    if (!blocked) readable.push(source);
  }
  return { readable, blockedFile };
});
