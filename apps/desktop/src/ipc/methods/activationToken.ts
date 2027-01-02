import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { isWaylandSession } from "../../snapShot/snapShot.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

/**
 * Electron has no API for an activation token, but gives one to the `xdg-open` that
 * shell.openPath starts. For that one launch `xdg-open` is a shell, and the opened path a script
 * that writes the token down.
 */
const captureActivationToken = Effect.fn("desktop.activationToken.capture")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-activation-" });
    const script = path.join(directory, "script");
    const output = path.join(directory, "token");
    // A link to the shell, because an executable script would not run from a noexec temp directory.
    yield* fs.symlink("/bin/sh", path.join(directory, "xdg-open"));
    yield* fs.writeFileString(script, `printf '%s\\n' "$XDG_ACTIVATION_TOKEN" > token\n`);
    yield* Effect.sync(() => {
      const prefix = `${directory}:`;
      env.PATH = `${prefix}${env.PATH ?? ""}`;
      try {
        // Starts the process before it returns, so nothing else has to see this PATH.
        void Electron.shell.openPath(script);
      } finally {
        env.PATH = env.PATH.replace(prefix, "");
      }
    });
    const written = yield* fs.readFileString(output).pipe(
      Effect.filterOrFail((text) => text.endsWith("\n")),
      Effect.retry(Schedule.spaced("2 millis")),
      Effect.timeout("500 millis"),
    );
    return written.trim() || null;
  },
  Effect.scoped,
  Effect.catch((error) =>
    Effect.logWarning("Could not get a Wayland activation token.", error).pipe(Effect.as(null)),
  ),
);

export const createActivationToken = makeIpcMethod({
  channel: IpcChannels.CREATE_ACTIVATION_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.createActivationToken")(function* () {
    const wayland = isWaylandSession(yield* HostProcess.Platform, yield* HostProcess.Environment);
    return wayland ? yield* captureActivationToken() : null;
  }),
});
