import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The browser binary that Google Chrome's Linux package installs and `google-chrome` runs. */
export const LINUX_GOOGLE_CHROME = "/opt/google/chrome/chrome";

export interface ServerBrowserExecutable {
  readonly path: string;
  readonly version: string;
}

class UnrecognizedVersionOutput extends Schema.TaggedError<UnrecognizedVersionOutput>()(
  "UnrecognizedVersionOutput",
  { output: Schema.String },
) {}

const compareVersions = (left: string, right: string) => {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

/**
 * Linux server tabs use installed Chrome when it is at least the pinned shell's version, because
 * Google sign-in refuses the shell. `none` is a logged fallback to the shell; a failed probe is
 * retried once first. macOS keeps the shell.
 */
export const find = Effect.fn("InstalledChrome.find")(function* (
  platform: NodeJS.Platform,
  minimumVersion: string,
) {
  if (platform !== "linux") return Option.none<ServerBrowserExecutable>();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Suspended, so a retry starts a new process instead of replaying the first one's outcome.
  const probe = Effect.suspend(() =>
    spawner.string(ChildProcess.make(LINUX_GOOGLE_CHROME, ["--version"], { stdin: "ignore" })),
  ).pipe(
    Effect.timeout("5 seconds"),
    Effect.flatMap((output) => {
      const version = /Google Chrome (\d+(?:\.\d+){3})/.exec(output)?.[1];
      return version === undefined
        ? Effect.fail(new UnrecognizedVersionOutput({ output }))
        : Effect.succeed(version);
    }),
    Effect.tapError((cause) =>
      Effect.logWarning("installed Chrome version probe failed", {
        path: LINUX_GOOGLE_CHROME,
        cause,
      }),
    ),
    Effect.retry({ times: 1 }),
  );
  const version = yield* probe.pipe(Effect.option);
  if (Option.isNone(version)) {
    yield* Effect.logWarning("falling back to chrome-headless-shell: installed Chrome unusable", {
      path: LINUX_GOOGLE_CHROME,
    });
    return Option.none<ServerBrowserExecutable>();
  }
  if (compareVersions(version.value, minimumVersion) < 0) {
    yield* Effect.logWarning("falling back to chrome-headless-shell: installed Chrome too old", {
      path: LINUX_GOOGLE_CHROME,
      version: version.value,
      minimumVersion,
    });
    return Option.none<ServerBrowserExecutable>();
  }
  return Option.some({ path: LINUX_GOOGLE_CHROME, version: version.value });
});
