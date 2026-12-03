import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as InstalledChrome from "./InstalledChrome.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";

/**
 * The browser for server tabs: installed Google Chrome at or above the pinned version, else T3's
 * own Chrome for Testing at that version (macOS only), else the headless shell. Google sign-in
 * refuses the shell, so an install in progress is reported rather than skipped; only a failed or
 * unsupported install falls back to the shell.
 */
export const select = Effect.fn("ServerBrowserExecutable.select")(function* (
  platform: NodeJS.Platform,
  homeDir: string = NodeOS.homedir(),
) {
  const installed = yield* InstalledChrome.find(platform, PreviewBrowser.VERSION, homeDir);
  if (Option.isSome(installed)) {
    return { ...installed.value, engine: "installed-chrome" as const };
  }
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const forTesting = yield* previewBrowser.chromeForTesting.pipe(
    Effect.asSome,
    Effect.catchTags({
      PreviewBrowserUnsupportedError: () => Effect.succeedNone,
      PreviewBrowserInstallError: (cause) =>
        Effect.logWarning(
          "falling back to chrome-headless-shell: Chrome for Testing did not install",
          { cause },
        ).pipe(Effect.as(Option.none<string>())),
    }),
  );
  if (Option.isSome(forTesting)) {
    return {
      path: forTesting.value,
      version: PreviewBrowser.VERSION,
      engine: "chrome-for-testing" as const,
    };
  }
  const path = yield* previewBrowser.executable;
  return { path, version: PreviewBrowser.VERSION, engine: "shell" as const };
});
