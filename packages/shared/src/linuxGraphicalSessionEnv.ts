import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";

const LINUX_GRAPHICAL_SESSION_ENV_KEYS: ReadonlySet<string> = new Set([
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
]);

// The user manager's environment over D-Bus. `systemctl show-environment` would
// shell-quote values with spaces as $'...', while this JSON carries them raw.
const decodeManagerEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.String) })),
);

export function hasGraphicalLinuxSession(env: NodeJS.ProcessEnv): boolean {
  return [env.DISPLAY, env.WAYLAND_DISPLAY].some(
    (value) => value !== undefined && value.trim().length > 0,
  );
}

// A key set to "" is a deliberate opt-out, so only undefined keys are filled.
function backfillLinuxGraphicalSessionEnv(
  env: NodeJS.ProcessEnv,
  graphicalEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  let next: NodeJS.ProcessEnv | undefined;
  for (const [key, value] of Object.entries(graphicalEnv)) {
    if (value === undefined || value.trim().length === 0 || env[key] !== undefined) {
      continue;
    }
    next ??= { ...env };
    next[key] = value;
  }
  return next ?? env;
}

// Boot services miss the desktop environment imported later into the systemd user manager.
export const readLinuxGraphicalSessionEnv = Effect.fn("linuxGraphicalSessionEnv.read")(
  function* () {
    const hostEnv = yield* HostProcess.Environment;
    if ((yield* HostProcess.Platform) !== "linux" || hasGraphicalLinuxSession(hostEnv)) {
      return {};
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner.string(
      ChildProcess.make(
        "busctl",
        [
          "--user",
          "--json=short",
          "get-property",
          "org.freedesktop.systemd1",
          "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager",
          "Environment",
        ],
        { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
      ),
    );
    const { data } = yield* decodeManagerEnvironment(output);
    return Object.fromEntries(
      data.flatMap((line) => {
        const separator = line.indexOf("=");
        const key = line.slice(0, separator);
        return separator > 0 && LINUX_GRAPHICAL_SESSION_ENV_KEYS.has(key)
          ? [[key, line.slice(separator + 1)]]
          : [];
      }),
    );
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed((): NodeJS.ProcessEnv => ({})),
);

/**
 * Reads the desktop session's display variables at spawn time. Does nothing by default, so tests
 * with their own spawner stay hermetic; the server provides `layer`.
 */
export const LinuxGraphicalSessionEnv = Context.Reference<Effect.Effect<NodeJS.ProcessEnv>>(
  "@t3tools/shared/LinuxGraphicalSessionEnv",
  { defaultValue: () => Effect.succeed({}) },
);

export const layer = Layer.effect(
  LinuxGraphicalSessionEnv,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const hasEntry = (directory: string, prefix: string) =>
      fileSystem.readDirectory(directory).pipe(
        Effect.map((names) => names.some((name) => name.startsWith(prefix))),
        Effect.orElseSucceed(() => false),
      );
    return Effect.gen(function* () {
      const runtimeDirectory = (yield* HostProcess.Environment).XDG_RUNTIME_DIR;
      // Headless servers have no display socket, so their spawns never wait for busctl.
      const hasDisplaySocket =
        (yield* hasEntry("/tmp/.X11-unix", "X")) ||
        (runtimeDirectory ? yield* hasEntry(runtimeDirectory, "wayland-") : false);
      return hasDisplaySocket ? yield* readLinuxGraphicalSessionEnv() : {};
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  }),
);

/**
 * Backfills `DISPLAY`, `WAYLAND_DISPLAY`, and `XAUTHORITY` from `LinuxGraphicalSessionEnv`
 * when both the target env and the server's own `HostProcess.Environment` lack a graphical session.
 */
export const withLinuxGraphicalSessionEnv = Effect.fn("linuxGraphicalSessionEnv.apply")(function* (
  env: NodeJS.ProcessEnv,
  readSessionEnv?: Effect.Effect<NodeJS.ProcessEnv>,
) {
  if (
    (yield* HostProcess.Platform) !== "linux" ||
    hasGraphicalLinuxSession(env) ||
    hasGraphicalLinuxSession(yield* HostProcess.Environment)
  ) {
    return env;
  }
  const reader = readSessionEnv ?? (yield* LinuxGraphicalSessionEnv);
  return backfillLinuxGraphicalSessionEnv(env, yield* reader);
});
