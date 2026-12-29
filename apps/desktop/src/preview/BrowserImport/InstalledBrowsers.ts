import type { BrowserImportSourceId, InstalledBrowser } from "@t3tools/contracts/browserImport";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { BROWSER_IMPORT_SOURCES } from "./Sources.ts";

/** Where a browser's app itself is on each OS; one without an entry is not looked for there. */
interface AppLocations {
  /** Bundles in the system's or the user's Applications folder. */
  readonly mac: ReadonlyArray<string>;
  /** Paths under Program Files or the user's local app data. */
  readonly windows?: ReadonlyArray<ReadonlyArray<string>>;
  /** Commands on the PATH. */
  readonly linux?: ReadonlyArray<string>;
}

const APP_LOCATIONS: Readonly<Record<BrowserImportSourceId, AppLocations>> = {
  chrome: {
    mac: ["Google Chrome.app"],
    windows: [["Google", "Chrome", "Application", "chrome.exe"]],
    linux: ["google-chrome", "google-chrome-stable"],
  },
  chromium: {
    mac: ["Chromium.app"],
    windows: [["Chromium", "Application", "chrome.exe"]],
    linux: ["chromium", "chromium-browser"],
  },
  edge: {
    mac: ["Microsoft Edge.app"],
    windows: [["Microsoft", "Edge", "Application", "msedge.exe"]],
    linux: ["microsoft-edge", "microsoft-edge-stable"],
  },
  brave: {
    mac: ["Brave Browser.app"],
    windows: [["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]],
    linux: ["brave-browser", "brave"],
  },
  vivaldi: {
    mac: ["Vivaldi.app"],
    windows: [["Vivaldi", "Application", "vivaldi.exe"]],
    linux: ["vivaldi", "vivaldi-stable"],
  },
  opera: {
    mac: ["Opera.app"],
    windows: [
      ["Programs", "Opera", "opera.exe"],
      ["Opera", "opera.exe"],
    ],
    linux: ["opera"],
  },
  arc: { mac: ["Arc.app"] },
  helium: {
    mac: ["Helium.app"],
    windows: [["imput", "Helium", "Application"]],
    linux: ["helium", "helium-browser"],
  },
  firefox: {
    mac: ["Firefox.app"],
    windows: [["Mozilla Firefox", "firefox.exe"]],
    linux: ["firefox"],
  },
  zen: {
    mac: ["Zen.app", "Zen Browser.app"],
    windows: [["Zen Browser", "zen.exe"]],
    linux: ["zen", "zen-browser"],
  },
  safari: { mac: ["Safari.app"] },
};

/**
 * The browsers whose app is on this computer. It looks only for the apps: a settings page lists
 * them as it opens, which must not read profiles, open cookie files or ask for access to them, as
 * finding what can be imported does. A browser kept elsewhere is missed, and pairs by link.
 */
export const listInstalledBrowsers = Effect.fn("InstalledBrowsers.listInstalledBrowsers")(
  function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const anyExists = (roots: ReadonlyArray<string | undefined>, paths: ReadonlyArray<string>) =>
      Effect.map(
        Effect.forEach(
          roots.flatMap((root) => (root ? paths.map((entry) => path.join(root, entry)) : [])),
          (candidate) => fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
        ),
        (found) => found.some(Boolean),
      );

    const isInstalled = Effect.fnUntraced(function* ({ mac, windows, linux }: AppLocations) {
      if (platform === "darwin") {
        const home = environment.HOME;
        return yield* anyExists(
          ["/Applications", home === undefined ? undefined : path.join(home, "Applications")],
          mac,
        );
      }
      if (platform === "win32") {
        return yield* anyExists(
          [environment.ProgramFiles, environment["ProgramFiles(x86)"], environment.LOCALAPPDATA],
          (windows ?? []).map((segments) => path.join(...segments)),
        );
      }
      for (const command of linux ?? []) {
        if (yield* isCommandAvailable(command)) return true;
      }
      return false;
    });

    return yield* Effect.filter(
      BROWSER_IMPORT_SOURCES.map(({ id, name }): InstalledBrowser => ({ id, name })),
      ({ id }) => isInstalled(APP_LOCATIONS[id]),
    );
  },
);
