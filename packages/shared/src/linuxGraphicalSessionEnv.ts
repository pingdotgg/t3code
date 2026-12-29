import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "./HostProcess.ts";

const LINUX_GRAPHICAL_SESSION_ENV_KEYS: ReadonlySet<string> = new Set([
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
]);

const LINUX_GRAPHICAL_SESSION_ENV_ARGS: ReadonlyArray<string> = [
  "--user",
  "--json=short",
  "get-property",
  "org.freedesktop.systemd1",
  "/org/freedesktop/systemd1",
  "org.freedesktop.systemd1.Manager",
  "Environment",
];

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

/** Fills missing graphical session vars into `env` without overriding defined keys (even `""`). */
export function backfillLinuxGraphicalSessionEnv(
  env: NodeJS.ProcessEnv,
  graphicalEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  let next: NodeJS.ProcessEnv | undefined;
  for (const [key, value] of Object.entries(graphicalEnv)) {
    if (
      value === undefined ||
      value.trim().length === 0 ||
      !LINUX_GRAPHICAL_SESSION_ENV_KEYS.has(key) ||
      env[key] !== undefined
    ) {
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
      return {} as NodeJS.ProcessEnv;
    }
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) {
      return {} as NodeJS.ProcessEnv;
    }
    const { stdout, exitCode } = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.value.spawn(
          ChildProcess.make("busctl", LINUX_GRAPHICAL_SESSION_ENV_ARGS, {
            stdin: "ignore",
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        );
        const [output, code] = yield* Effect.all(
          [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
          { concurrency: "unbounded" },
        );
        return { stdout: output, exitCode: code };
      }),
    );
    if (exitCode !== 0) {
      return {} as NodeJS.ProcessEnv;
    }
    const { data } = yield* decodeManagerEnvironment(stdout);
    return Object.fromEntries(
      data.flatMap((line) => {
        const separator = line.indexOf("=");
        const key = line.slice(0, separator);
        const value = line.slice(separator + 1);
        return separator > 0 && LINUX_GRAPHICAL_SESSION_ENV_KEYS.has(key) && value.trim().length > 0
          ? [[key, value]]
          : [];
      }),
    );
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed((): NodeJS.ProcessEnv => ({})),
);

/**
 * Live reader for the Linux systemd user manager's graphical session variables.
 * Defaults to a no-op so unit tests with custom spawners stay hermetic; the server runtime
 * provides `layerLinuxGraphicalSessionEnv`.
 */
export const LinuxGraphicalSessionEnv = Context.Reference<Effect.Effect<NodeJS.ProcessEnv>>(
  "@t3tools/shared/LinuxGraphicalSessionEnv",
  {
    defaultValue: () => Effect.succeed({}),
  },
);

export const layerLinuxGraphicalSessionEnv = Layer.effect(
  LinuxGraphicalSessionEnv,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return readLinuxGraphicalSessionEnv().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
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
  const graphicalEnv = yield* reader;
  return backfillLinuxGraphicalSessionEnv(env, graphicalEnv);
});
