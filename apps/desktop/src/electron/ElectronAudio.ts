// oxlint-disable effecttsgo/global-timers -- The shared native restart deadline must outlive individual IPC callers.
import * as NodeProcess from "node:process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { app, systemPreferences, type Details, type Event } from "electron";

class AudioServiceRestartError extends Schema.TaggedError<AudioServiceRestartError>()(
  "AudioServiceRestartError",
  { cause: Schema.Defect() },
) {}

let pendingRestart: Promise<boolean> | undefined;

export const restart = Effect.fn("ElectronAudio.restart")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux" && platform !== "darwin") return false;
  // While macOS asks for microphone access, getUserMedia is waiting on the user, not a stuck service.
  if (platform === "darwin" && systemPreferences.getMediaAccessStatus("microphone") !== "granted")
    return false;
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
      // A failed PulseAudio context, or a CoreAudio input whose IO thread start keeps timing out,
      // survives new getUserMedia calls; Chromium reconnects when its utility exits.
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
