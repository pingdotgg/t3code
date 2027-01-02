// oxlint-disable-next-line effecttsgo/node-builtin-import -- Absolute-path validation is synchronous and platform-dependent.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

const SESSION_ADDRESS_PREFIX = "DBUS_SESSION_BUS_ADDRESS=";

/** A server launcher can pin its gh wrapper independently of login-shell PATH ordering. */
export const ghExecutable = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const override = environment.T3CODE_GH_PATH?.trim();
  return override && path.isAbsolute(override) ? override : "gh";
});

/**
 * gh reads its keyring through godbus, which autolaunches a `dbus-launch` daemon that outlives gh
 * when no session bus is configured or discoverable. On WSL and headless hosts each lookup leaks one
 * until inotify runs out, so only then turn the bus off and let the keyring read fail.
 */
export const makeGhProcess = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  const executable = yield* ghExecutable;

  const noBusToDiscover = Effect.gen(function* () {
    if (platform === "darwin" || userId === undefined) return false;
    const runtimeDir = `/run/user/${userId}`;
    // godbus takes the bus socket if stat finds anything there, but uses `dbus-session` only
    // when it reads as `DBUS_SESSION_BUS_ADDRESS=<address>`; otherwise it still autolaunches.
    if (yield* fileSystem.exists(`${runtimeDir}/bus`).pipe(Effect.orElseSucceed(() => true))) {
      return false;
    }
    const session = yield* fileSystem
      .readFileString(`${runtimeDir}/dbus-session`)
      .pipe(Effect.orElseSucceed(() => ""));
    if (!session.startsWith(SESSION_ADDRESS_PREFIX)) return true;
    // Trailing line breaks are not an address; a loop keeps this linear on a malformed file.
    let end = session.length;
    while (
      end > SESSION_ADDRESS_PREFIX.length &&
      (session[end - 1] === "\n" || session[end - 1] === "\r")
    ) {
      end--;
    }
    return end === SESSION_ADDRESS_PREFIX.length;
  });

  return {
    executable,
    run: (input) => {
      const resolved =
        executable === "gh" || input.command !== "gh" ? input : { ...input, command: executable };
      // The spawn's own env extends the host's, so its address is the one gh will see.
      const address =
        input.env !== undefined && "DBUS_SESSION_BUS_ADDRESS" in input.env
          ? input.env.DBUS_SESSION_BUS_ADDRESS
          : environment.DBUS_SESSION_BUS_ADDRESS;
      if (address && address !== "autolaunch:") return process.run(resolved);
      return noBusToDiscover.pipe(
        Effect.flatMap((missing) =>
          process.run(
            missing
              ? { ...resolved, env: { ...resolved.env, DBUS_SESSION_BUS_ADDRESS: "disabled:" } }
              : resolved,
          ),
        ),
      );
    },
  } satisfies SourceControlHost.SourceControlHost["Service"]["process"] & {
    readonly executable: string;
  };
});
