import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The browser binary that Google Chrome's Linux package installs and `google-chrome` runs. */
export const LINUX_GOOGLE_CHROME = "/opt/google/chrome/chrome";

export interface ServerBrowserExecutable {
  readonly path: string;
  readonly version: string;
}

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
 * Google sign-in refuses chrome-headless-shell, so Linux server tabs use installed Chrome when it is
 * at least the pinned shell's version, which keeps the pin's security floor and its profiles.
 * macOS keeps the shell until a full Chrome there is shown to stay off the Dock.
 */
export const find = Effect.fn("InstalledChrome.find")(function* (
  platform: NodeJS.Platform,
  minimumVersion: string,
) {
  if (platform !== "linux") return Option.none<ServerBrowserExecutable>();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner
    .string(ChildProcess.make(LINUX_GOOGLE_CHROME, ["--version"], { stdin: "ignore" }))
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  const version = /Google Chrome (\d+(?:\.\d+){3})/.exec(output)?.[1];
  return version !== undefined && compareVersions(version, minimumVersion) >= 0
    ? Option.some({ path: LINUX_GOOGLE_CHROME, version })
    : Option.none<ServerBrowserExecutable>();
});
