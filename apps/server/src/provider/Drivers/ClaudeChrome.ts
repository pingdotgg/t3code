import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// The Chrome Web Store id of Claude in Chrome, the extension Claude Code connects to.
const CLAUDE_IN_CHROME_EXTENSION_ID = "fcoeoabgfenejglbffodgkkbkcdhcgfn";

// The Chromium-family browsers Claude Code connects to, as user data folders.
const browserDataRoots = (
  platform: NodeJS.Platform,
  home: string,
  environment: NodeJS.ProcessEnv,
  path: Path.Path,
): ReadonlyArray<string> => {
  if (platform === "darwin") {
    const support = path.join(home, "Library", "Application Support");
    return [
      "Google/Chrome",
      "Google/Chrome Beta",
      "Google/Chrome Canary",
      "Chromium",
      "Microsoft Edge",
      "BraveSoftware/Brave-Browser",
      "Arc/User Data",
      "Vivaldi",
      "com.operasoftware.Opera",
    ].map((folder) => path.join(support, folder));
  }
  if (platform === "win32") {
    const local = environment.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    const roaming = environment.APPDATA ?? path.join(home, "AppData", "Roaming");
    return [
      ...[
        "Google/Chrome/User Data",
        "Google/Chrome Beta/User Data",
        "Google/Chrome SxS/User Data",
        "Chromium/User Data",
        "Microsoft/Edge/User Data",
        "BraveSoftware/Brave-Browser/User Data",
        "Vivaldi/User Data",
      ].map((folder) => path.join(local, folder)),
      path.join(roaming, "Opera Software", "Opera Stable"),
    ];
  }
  if (platform === "linux") {
    // The XDG spec ignores an empty or relative XDG_CONFIG_HOME.
    const xdgConfig = environment.XDG_CONFIG_HOME;
    const config =
      xdgConfig !== undefined && path.isAbsolute(xdgConfig)
        ? xdgConfig
        : path.join(home, ".config");
    return [
      "google-chrome",
      "google-chrome-beta",
      "google-chrome-unstable",
      "chromium",
      "microsoft-edge",
      "BraveSoftware/Brave-Browser",
      "vivaldi",
      "opera",
    ].map((folder) => path.join(config, folder));
  }
  return [];
};

const isProfileFolder = (name: string) => name === "Default" || /^Profile \d+$/.test(name);

/**
 * Whether a browser profile on the machine that runs Claude has the Claude in Chrome
 * extension. Claude Code itself picks which browser it connects to.
 */
export const hasClaudeInChromeExtension = Effect.fn("hasClaudeInChromeExtension")(function* (host: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const roots = browserDataRoots(host.platform, host.home, host.environment, path);
  const profiles = yield* Effect.forEach(
    roots,
    (root) =>
      fileSystem.readDirectoryEntries(root).pipe(
        Effect.map(directoryCandidateNames),
        // Opera keeps its one profile in the data folder itself.
        Effect.map((names) => [
          root,
          ...names.filter(isProfileFolder).map((name) => path.join(root, name)),
        ]),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      ),
    { concurrency: "unbounded" },
  );
  const installed = yield* Effect.forEach(
    profiles.flat(),
    (profile) =>
      fileSystem
        .exists(path.join(profile, "Extensions", CLAUDE_IN_CHROME_EXTENSION_ID))
        .pipe(Effect.orElseSucceed(() => false)),
    { concurrency: "unbounded" },
  );
  return installed.includes(true);
});

const decodeChromeDefault = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ claudeInChromeDefaultEnabled: Schema.optional(Schema.Unknown) }),
  ),
);

/**
 * Claude Code's "Enabled by default" Chrome setting from its global config:
 * false once the user turned it off in /chrome or declined the startup offer.
 * A config that exists but cannot be read counts as off, so a read error never
 * turns Chrome on over an opt-out.
 */
export const readClaudeInChromeDefaultEnabled = Effect.fn("readClaudeInChromeDefaultEnabled")(
  function* (accountConfigPath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.readFileString(accountConfigPath).pipe(
      Effect.flatMap(decodeChromeDefault),
      Effect.map(({ claudeInChromeDefaultEnabled }) =>
        typeof claudeInChromeDefaultEnabled === "boolean"
          ? claudeInChromeDefaultEnabled
          : undefined,
      ),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.orElseSucceed(() => false),
    );
  },
);
