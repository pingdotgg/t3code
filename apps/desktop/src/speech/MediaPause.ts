import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath, windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { JXA_STDIN_ARGS } from "../electron/MacJxa.ts";
import macScript from "./mediaPause.jxa.js?raw";
import windowsScript from "./mediaPause.ps1?raw";

/** Longer than either script waits for a player, including a PowerShell cold start. */
const RESUME_TIMEOUT = "10 seconds";

type Renderer = Pick<Electron.WebContents, "on" | "removeListener">;

/** Pauses other apps' media while the microphone is open. Does nothing on Linux. */
export class MediaPause extends Context.Service<
  MediaPause,
  {
    /**
     * Returns at once; the microphone never waits for a player. Media also resumes when `renderer`
     * reloads, crashes or closes, because its recording ends without a `resume`.
     */
    readonly pause: (renderer: Renderer | undefined) => Effect.Effect<void>;
    readonly resume: Effect.Effect<void>;
  }
>()("@t3tools/desktop/speech/MediaPause") {}

/** `released` ends the pipe the script waits on. A crash closes the same pipe. */
function makeCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  released: Deferred.Deferred<void>,
) {
  const held = Stream.fromEffectDrain(Deferred.await(released));
  if (platform === "darwin")
    return ChildProcess.make("/usr/bin/osascript", JXA_STDIN_ARGS, {
      stdin: Stream.encodeText(Stream.make(macScript)),
      stdout: "ignore",
      stderr: "ignore",
      additionalFds: { fd3: { type: "input", stream: held } },
    });
  if (platform === "win32")
    // Node ends its direct children with it on Windows. Behind cmd.exe, PowerShell outlives a crash
    // long enough to resume. cmd.exe takes at most 8,191 characters.
    return ChildProcess.make(
      windowsSystem32Path(env, "cmd.exe"),
      [
        "/d",
        "/c",
        windowsPowerShellPath(env),
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(windowsScript.replace(/^\s*#.*\n/gm, ""), "utf16le").toString("base64"),
      ],
      { stdin: held, stdout: "ignore", stderr: "ignore" },
    );
  return undefined;
}

export const layer = Layer.effect(
  MediaPause,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const env = yield* HostProcess.Environment;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    // A new pause waits for the previous resume, or it would find the media still paused.
    const permit = yield* Semaphore.make(1);
    let active:
      | {
          readonly released: Deferred.Deferred<void>;
          readonly script: Fiber.Fiber<void>;
          readonly unwatch: () => void;
        }
      | undefined;

    const pause = Effect.fn("MediaPause.pause")(function* (renderer: Renderer | undefined) {
      if (active) return;
      const released = yield* Deferred.make<void>();
      const command = makeCommand(platform, env, released);
      if (!command) return;
      const script = yield* Effect.scoped(
        spawner.spawn(command).pipe(Effect.flatMap((handle) => handle.exitCode)),
      ).pipe(
        Effect.flatMap((exitCode) =>
          exitCode === 0
            ? Effect.void
            : Effect.logWarning("Could not pause media for dictation", { exitCode }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not pause media for dictation", { cause }),
        ),
        // Outlives the IPC call; `resume` and the finalizer below end it.
        Effect.forkDetach,
      );
      const abandon = () => void runFork(resume);
      const unwatch = () => {
        renderer?.removeListener("did-navigate", abandon);
        renderer?.removeListener("render-process-gone", abandon);
        renderer?.removeListener("destroyed", abandon);
      };
      renderer?.on("did-navigate", abandon);
      renderer?.on("render-process-gone", abandon);
      renderer?.on("destroyed", abandon);
      active = { released, script, unwatch };
    }, permit.withPermits(1));

    const resume: Effect.Effect<void> = Effect.gen(function* () {
      if (!active) return;
      const { released, script, unwatch } = active;
      active = undefined;
      unwatch();
      yield* Deferred.succeed(released, undefined);
      yield* Fiber.join(script).pipe(
        Effect.timeoutOrElse({
          duration: RESUME_TIMEOUT,
          orElse: () => Fiber.interrupt(script).pipe(Effect.asVoid),
        }),
      );
    }).pipe(permit.withPermits(1), Effect.uninterruptible, Effect.withSpan("MediaPause.resume"));

    yield* Effect.addFinalizer(() => resume);
    return MediaPause.of({ pause, resume });
  }),
);
