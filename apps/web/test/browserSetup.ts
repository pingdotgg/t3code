import { beforeEach } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import { initializeI18n } from "../src/i18n/initializeI18n";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts. Moves Playwright's mouse off the page. */
    resetPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Presses the primary button where the mouse is, without releasing. */
    pointerDown: () => Promise<void>;
    /** Defined in vite.config.ts. Releases the primary button. */
    pointerUp: () => Promise<void>;
  }
}

// Files in one browser session share an origin, so storage a previous file persisted (a collapsed
// sidebar folder, or a cached server config for the shared fake environment) would seed this
// file's stores when they load. Setup runs before those imports.
localStorage.clear();
sessionStorage.clear();
// A connection another file still holds open blocks the delete; it stays queued, and any later open
// waits behind it, so waiting for "blocked" is enough.
await Promise.all(
  (await indexedDB.databases()).map(
    ({ name }) =>
      new Promise<void>((resolve) => {
        if (name === undefined) return resolve();
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      }),
  ),
);

// Playwright's mouse outlives each test and each file, so whatever the next test mounts
// under its last position starts hovered. Registered here rather than in render() so tests
// that mount without it are covered too. Before each test, not after: a timed-out test keeps
// running and can move the mouse after its own afterEach.
beforeEach(async () => {
  await commands.resetPointer();
});

// The app initializes GT at startup; components using its hooks need the same here.
initializeI18n();
