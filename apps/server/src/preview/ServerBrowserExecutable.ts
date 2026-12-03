import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as InstalledChrome from "./InstalledChrome.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";

/**
 * The browser for server tabs: installed Google Chrome at or above the pin, else T3's Chrome for
 * Testing (macOS), else the headless shell, which Google sign-in refuses. A failed Chrome for Testing
 * install reaches a persistent profile as an error: the shell would write cookies Chrome for Testing
 * later drops. One install wait is shared across the whole call (tool calls time out near 60 s).
 */
export const select = Effect.fn("ServerBrowserExecutable.select")(function* (
  platform: NodeJS.Platform,
  request: { readonly persistent: boolean },
  homeDir: string = NodeOS.homedir(),
) {
  const startedAt = yield* Clock.currentTimeMillis;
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
        request.persistent
          ? Effect.fail(cause)
          : Effect.logWarning(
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
  const now = yield* Clock.currentTimeMillis;
  const remaining = Duration.max(
    Duration.millis(0),
    Duration.subtract(
      Duration.fromInputUnsafe(PreviewBrowser.INSTALL_WAIT),
      Duration.millis(now - startedAt),
    ),
  );
  const path = yield* previewBrowser.executableWithin(remaining);
  return { path, version: PreviewBrowser.VERSION, engine: "shell" as const };
});
