import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The browser binary that Google Chrome's Linux package installs and `google-chrome` runs. */
export const LINUX_GOOGLE_CHROME = "/opt/google/chrome/chrome";

/** The binary inside Google Chrome's macOS app bundle. */
const MACOS_BUNDLE_BINARY = "Google Chrome.app/Contents/MacOS/Google Chrome";

/** Where Chrome's macOS app may live: the system folder, then the user's own. */
const macosGoogleChrome = (homeDir: string) => [
  `/Applications/${MACOS_BUNDLE_BINARY}`,
  `${homeDir}/Applications/${MACOS_BUNDLE_BINARY}`,
];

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

const isNotInstalled = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "reason" in cause &&
  (cause.reason as { readonly _tag?: string } | null)?._tag === "NotFound";

/**
 * Linux and macOS server tabs use installed Chrome when it is at least the pinned shell's version,
 * because Google sign-in refuses the shell. `none` is a logged fallback to the shell; a failed probe
 * is retried once first. On macOS Chrome may be in either Applications folder, so a folder without it
 * is skipped quietly, and a Mac with no Chrome at all falls back without a warning.
 */
export const find = Effect.fn("InstalledChrome.find")(function* (
  platform: NodeJS.Platform,
  minimumVersion: string,
  homeDir: string = NodeOS.homedir(),
) {
  const candidates =
    platform === "linux"
      ? [LINUX_GOOGLE_CHROME]
      : platform === "darwin"
        ? macosGoogleChrome(homeDir)
        : [];
  if (candidates.length === 0) return Option.none<ServerBrowserExecutable>();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Only macOS has several places to look, so only there is an absent binary not a failure.
  const absentIsNormal = platform === "darwin";
  let failed = false;
  for (const path of candidates) {
    // Suspended, so a retry starts a new process instead of replaying the first one's outcome.
    const probe = Effect.suspend(() =>
      spawner.string(ChildProcess.make(path, ["--version"], { stdin: "ignore" })),
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.flatMap((output) => {
        const version = /Google Chrome (\d+(?:\.\d+){3})/.exec(output)?.[1];
        return version === undefined
          ? Effect.fail(new UnrecognizedVersionOutput({ output }))
          : Effect.succeed(version);
      }),
      Effect.tapError((cause) =>
        absentIsNormal && isNotInstalled(cause)
          ? Effect.void
          : Effect.logWarning("installed Chrome version probe failed", { path, cause }),
      ),
      Effect.retry({ times: 1, while: (cause) => !(absentIsNormal && isNotInstalled(cause)) }),
    );
    const probed = yield* Effect.result(probe);
    if (probed._tag === "Failure") {
      failed ||= !(absentIsNormal && isNotInstalled(probed.failure));
      continue;
    }
    if (compareVersions(probed.success, minimumVersion) < 0) {
      yield* Effect.logWarning("falling back to chrome-headless-shell: installed Chrome too old", {
        path,
        version: probed.success,
        minimumVersion,
      });
      continue;
    }
    return Option.some({ path, version: probed.success });
  }
  if (failed) {
    yield* Effect.logWarning("falling back to chrome-headless-shell: installed Chrome unusable", {
      path: candidates[0],
    });
  }
  return Option.none<ServerBrowserExecutable>();
});
