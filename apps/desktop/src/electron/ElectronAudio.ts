// oxlint-disable effecttsgo/global-timers -- The shared native restart deadline must outlive individual IPC callers.
import * as NodeProcess from "node:process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { DesktopSound } from "@t3tools/contracts/ipc";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { app, type Details, type Event } from "electron";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

class AudioServiceRestartError extends Schema.TaggedError<AudioServiceRestartError>()(
  "AudioServiceRestartError",
  { cause: Schema.Defect() },
) {}

let pendingRestart: Promise<boolean> | undefined;

export const restart = Effect.fn("ElectronAudio.restart")(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  return yield* Effect.tryPromise({
    try: () => {
      if (pendingRestart) return pendingRestart;
      const audio = app
        .getAppMetrics()
        .find(
          (metric) =>
            metric.type === "Utility" && metric.serviceName === "audio.mojom.AudioService",
        );
      if (!audio) return Promise.resolve(false);
      // A failed PulseAudio context survives new getUserMedia calls; Chromium reconnects when its utility exits.
      pendingRestart = new Promise<boolean>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          app.removeListener("child-process-gone", onGone);
        };
        const onGone = (_event: Event, details: Details) => {
          if (details.type === "Utility" && details.serviceName === audio.serviceName) {
            cleanup();
            resolve(true);
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          resolve(false);
        }, 5_000);
        app.on("child-process-gone", onGone);
        try {
          NodeProcess.kill(audio.pid, "SIGTERM");
        } catch (cause) {
          cleanup();
          reject(cause);
        }
      }).finally(() => {
        pendingRestart = undefined;
      });
      return pendingRestart;
    },
    catch: (cause) => new AudioServiceRestartError({ cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not restart the audio service", cause).pipe(Effect.as(false)),
    ),
  );
});

/** Chromium's audio process stays for the whole session once a page plays a sound; paplay exits. */
export const play = Effect.fn("ElectronAudio.play")(function* (sound: DesktopSound) {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const env = stripAppImageRuntimeEnv(yield* HostProcess.Environment);
  return yield* spawner
    .exitCode(
      ChildProcess.make(
        "paplay",
        [
          "--raw",
          "--format=float32ne",
          `--rate=${sound.sampleRate}`,
          `--channels=${sound.channels}`,
          `--client-name=${app.getName()}`,
          "--stream-name=Playback",
          `--property=application.icon_name=${environment.linuxDesktopEntryName.replace(/\.desktop$/u, "")}`,
        ],
        {
          env,
          extendEnv: false,
          stdin: Stream.make(sound.samples),
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "1 second",
        },
      ),
    )
    .pipe(
      Effect.map((exitCode) => exitCode === 0),
      Effect.timeout("10 seconds"),
      // Not installed, or no PulseAudio server: Chromium can still reach ALSA.
      Effect.orElseSucceed(() => false),
    );
});
