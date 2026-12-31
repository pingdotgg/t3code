import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";

const HEADER_BYTES = 12;
// A 4K screen is about 1 MB as JPEG; a larger count means the stream is no longer in step.
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_SCREEN_EDGE = 32_768;
const COMMAND_BACKLOG = 256;
const STDERR_TAIL_CHARS = 2_000;
// The helper releases held keys and buttons when its stdin ends, then exits.
const RELEASE_TIMEOUT = Duration.seconds(2);
const FORCE_KILL_AFTER = Duration.seconds(1);

// Numbers are bounded loosely: a refused `up` would leave a button or key held on the host.
const uint = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 0, maximum }));
const Modifiers = uint(15);
const KeyName = Schema.String.check(Schema.isMaxLength(64));

/**
 * One line of the helper's stdin. The pointer and key shapes are the viewer's
 * `PreviewStreamInput`, with coordinates in native screen px. Viewer messages are decoded
 * through this, so nothing else reaches the helper.
 */
export const RemoteDesktopCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("mouse"),
    action: Schema.Literals(["move", "down", "up"]),
    x: Schema.Finite,
    y: Schema.Finite,
    button: Schema.Literals(["none", "left", "middle", "right"]),
    buttons: uint(31),
    clickCount: uint(255),
    modifiers: Modifiers,
  }),
  Schema.Struct({
    type: Schema.Literal("wheel"),
    x: Schema.Finite,
    y: Schema.Finite,
    deltaX: Schema.Finite,
    deltaY: Schema.Finite,
    modifiers: Modifiers,
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    action: Schema.Literals(["down", "up"]),
    key: KeyName,
    code: KeyName,
    keyCode: Schema.optionalKey(uint(65_535)),
    text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
    modifiers: Modifiers,
  }),
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String.check(Schema.isMaxLength(16_384)),
  }),
  Schema.Struct({ type: Schema.Literal("releaseControl") }),
  Schema.Struct({ type: Schema.Literal("pause") }),
  Schema.Struct({ type: Schema.Literal("resume") }),
  Schema.Struct({
    type: Schema.Literal("frameCap"),
    maxWidth: Schema.Int.check(Schema.isGreaterThan(0)),
    maxHeight: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
export type RemoteDesktopCommand = typeof RemoteDesktopCommand.Type;

export interface RemoteDesktopFrame {
  readonly data: Uint8Array;
  /** The screen's size in native px, which pointer coordinates are in. */
  readonly width: number;
  readonly height: number;
}

export interface RemoteDesktopSession {
  /** Holds the newest frame only: one never taken is replaced, since the helper is never held up. */
  readonly frames: Queue.Dequeue<RemoteDesktopFrame>;
  /** Waits while the helper is behind on its input, so a stalled helper holds the viewer up. */
  readonly send: (command: RemoteDesktopCommand) => Effect.Effect<void>;
  /**
   * Completes when the helper exits or its output stops making sense, with what to tell the
   * viewer where the helper's exit code says why.
   */
  readonly ended: Effect.Effect<string | undefined>;
}

export class RemoteDesktopUnavailableError extends Schema.TaggedError<RemoteDesktopUnavailableError>()(
  "RemoteDesktopUnavailableError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class RemoteDesktopHost extends Context.Service<
  RemoteDesktopHost,
  {
    /** Starts the helper for one viewer. Closing the scope releases held inputs and ends it. */
    readonly open: Effect.Effect<RemoteDesktopSession, RemoteDesktopUnavailableError, Scope.Scope>;
  }
>()("t3/remoteDesktop/RemoteDesktopHost") {}

/** Shown for a helper that never reached the desktop, whether or not it said so. */
export const NO_DESKTOP_SESSION =
  "Remote desktop could not reach a desktop. The server must run inside a signed-in desktop session.";

const macPermission = (permission: string) =>
  `Remote desktop needs ${permission} access. In System Settings > Privacy & Security > ${permission}, allow the app that starts T3 Code (the T3 Code app, or your terminal), then restart it.`;

/** What the helper's exit codes mean. Its stderr never reaches a viewer. */
const EXIT_REASONS: Readonly<Record<number, string>> = {
  10: macPermission("Screen Recording"),
  11: macPermission("Accessibility"),
  12: NO_DESKTOP_SESSION,
  // The helper cannot tell why, so this names the usual cause without asserting it.
  13: "Remote desktop could not start capturing this Mac's screen. Check the Mac for a screen recording prompt, then reconnect.",
};

/** The helper captures with ScreenCaptureKit, which macOS 12.3 (Darwin 21.4) brought. */
const hasScreenCapture = (kernelRelease: string) => {
  const [major = 0, minor = 0] = kernelRelease.split(".").map(Number);
  return major > 21 || (major === 21 && minor >= 4);
};

/**
 * Why this server cannot reach a desktop, or undefined where it may. Linux needs an X11
 * display of its own. Windows and macOS have no such marker: a server outside a signed-in
 * session, or without the permissions macOS asks for, finds out when the helper exits.
 */
const unsupportedReason = (
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  kernelRelease: string,
): string | undefined => {
  if (platform === "win32") return undefined;
  if (platform === "darwin") {
    return hasScreenCapture(kernelRelease)
      ? undefined
      : "Remote desktop needs macOS 12.3 or later.";
  }
  if (platform !== "linux") return "Remote desktop is not supported on this host.";
  if (environment.WAYLAND_DISPLAY || environment.XDG_SESSION_TYPE === "wayland") {
    return "Remote desktop does not support Wayland sessions yet.";
  }
  return environment.DISPLAY
    ? undefined
    : "Remote desktop needs an X11 session, and this server was started without one.";
};

/**
 * The helper this server may run: beside the bundled resource monitor, or the crate's own
 * build in a checkout. Nothing else names it, so no setting or request can choose a command.
 */
const findHelper = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const name = platform === "win32" ? "t3-desktop-remote.exe" : "t3-desktop-remote";
  const directories = [
    ...(config.resourceMonitorPath ? [path.dirname(config.resourceMonitorPath)] : []),
    path.resolve(import.meta.dirname, "resource-monitor", `${platform}-${architecture}`),
    path.resolve(import.meta.dirname, "resource-monitor"),
    path.resolve(import.meta.dirname, "../resource-monitor"),
    path.resolve(import.meta.dirname, "../../../../native/desktop-remote/target/release"),
    path.resolve(import.meta.dirname, "../../../native/desktop-remote/target/release"),
  ];
  for (const directory of directories) {
    const candidate = path.join(directory, name);
    const stat = yield* fileSystem.stat(candidate).pipe(Effect.option);
    if (
      Option.isSome(stat) &&
      stat.value.type === "File" &&
      // Windows has no exec bit.
      (platform === "win32" || (stat.value.mode & 0o111) !== 0)
    ) {
      return Option.some(candidate);
    }
  }
  return Option.none<string>();
});

/** Why this host cannot stream its desktop, or the helper that can. */
const resolveHelper = Effect.gen(function* () {
  const reason = unsupportedReason(
    yield* HostProcess.Platform,
    yield* HostProcess.Environment,
    yield* HostProcess.KernelRelease,
  );
  if (reason !== undefined) return yield* new RemoteDesktopUnavailableError({ reason });
  const helper = yield* findHelper;
  if (Option.isNone(helper)) {
    return yield* new RemoteDesktopUnavailableError({
      reason: "The remote desktop helper is not installed on this host.",
    });
  }
  return helper.value;
});

/** The `remoteDesktop` capability: whether this host could stream its desktop if switched on. */
export const supported = resolveHelper.pipe(
  Effect.as(true),
  Effect.orElseSucceed(() => false),
);

/**
 * Splits the helper's stdout into frames: a 12-byte header of three big-endian uint32s (JPEG
 * byte count, native width, native height), then the JPEG. Returns false once a header cannot
 * be one, since nothing after it can be trusted to line up.
 */
export const makeFrameParser = (onFrame: (frame: RemoteDesktopFrame) => void) => {
  const header = Buffer.alloc(HEADER_BYTES);
  let headerFilled = 0;
  let body: Buffer | null = null;
  let bodyFilled = 0;
  let width = 0;
  let height = 0;
  return (chunk: Uint8Array): boolean => {
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (body === null) {
        const take = Math.min(HEADER_BYTES - headerFilled, chunk.byteLength - offset);
        header.set(chunk.subarray(offset, offset + take), headerFilled);
        headerFilled += take;
        offset += take;
        if (headerFilled < HEADER_BYTES) break;
        headerFilled = 0;
        const size = header.readUInt32BE(0);
        width = header.readUInt32BE(4);
        height = header.readUInt32BE(8);
        if (
          size === 0 ||
          size > MAX_FRAME_BYTES ||
          width === 0 ||
          width > MAX_SCREEN_EDGE ||
          height === 0 ||
          height > MAX_SCREEN_EDGE
        ) {
          return false;
        }
        body = Buffer.allocUnsafe(size);
        bodyFilled = 0;
        continue;
      }
      const take = Math.min(body.byteLength - bodyFilled, chunk.byteLength - offset);
      body.set(chunk.subarray(offset, offset + take), bodyFilled);
      bodyFilled += take;
      offset += take;
      if (bodyFilled === body.byteLength) {
        onFrame({ data: body, width, height });
        body = null;
      }
    }
    return true;
  };
};

const encodeCommand = Schema.encodeSync(Schema.fromJsonString(RemoteDesktopCommand));

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const context = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
  >();

  const open: RemoteDesktopHost["Service"]["open"] = Effect.gen(function* () {
    const helper = yield* resolveHelper.pipe(Effect.provideContext(context));
    const commands = yield* Queue.bounded<string, Cause.Done>(COMMAND_BACKLOG);
    const frames = yield* Queue.sliding<RemoteDesktopFrame>(1);
    const ended = yield* Deferred.make<string | undefined>();
    const handle = yield* spawner
      .spawn(
        // No arguments and no shell: the helper takes everything over stdin.
        ChildProcess.make(helper, [], {
          stdin: { stream: Stream.fromQueue(commands).pipe(Stream.encodeText) },
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
          forceKillAfter: FORCE_KILL_AFTER,
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new RemoteDesktopUnavailableError({
              reason: "The remote desktop helper could not start.",
              cause,
            }),
        ),
      );
    let stderrTail = "";
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    let closing = false;
    let malformed = false;
    const parse = makeFrameParser((frame) => Queue.offerUnsafe(frames, frame));
    yield* handle.stdout.pipe(
      Stream.takeWhile((chunk) => {
        malformed = !parse(chunk);
        return !malformed;
      }),
      Stream.runDrain,
      Effect.ignore,
      Effect.andThen(
        Effect.suspend(() => {
          // Its output also ends when the session closes it, which is no news.
          if (closing) return Effect.void;
          // A helper that closed its own output is exiting; one cut off here may never.
          const exitCode = malformed
            ? Effect.succeedNone
            : handle.exitCode.pipe(
                Effect.timeoutOption(RELEASE_TIMEOUT),
                Effect.orElseSucceed(Option.none),
              );
          return exitCode.pipe(
            Effect.map(Option.getOrUndefined),
            Effect.tap((code) =>
              Effect.logWarning("remote desktop helper stopped unexpectedly", {
                malformed,
                exitCode: code,
                // Only for an exit nothing else explains, and only here in the server's log.
                ...(code !== undefined && code in EXIT_REASONS
                  ? {}
                  : { stderr: stderrTail.trim() }),
              }),
            ),
            Effect.flatMap((code) =>
              Deferred.succeed(ended, code === undefined ? undefined : EXIT_REASONS[code]),
            ),
          );
        }),
      ),
      Effect.ensuring(Deferred.succeed(ended, undefined)),
      Effect.forkScoped,
    );
    // Registered last, so it runs first, while the helper's output is still read and it cannot
    // block on a full pipe. Ending stdin makes the helper release everything the viewer held
    // down, so what the viewer had queued is dropped instead of played out first. A helper
    // that does not exit in time is killed by the spawner.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closing = true;
      }).pipe(
        Effect.andThen(Queue.end(commands)),
        Effect.andThen(Queue.clear(commands)),
        Effect.andThen(handle.exitCode),
        Effect.timeoutOption(RELEASE_TIMEOUT),
        Effect.ignore,
      ),
    );
    return {
      frames,
      send: (command) => Queue.offer(commands, `${encodeCommand(command)}\n`).pipe(Effect.asVoid),
      ended: Deferred.await(ended),
    };
  });

  return RemoteDesktopHost.of({ open });
});

export const layer = Layer.effect(RemoteDesktopHost, make);
