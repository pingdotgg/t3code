import "./index.css";

import { beforeEach } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts. Moves Playwright's mouse off the page. */
    resetPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Moves Playwright's mouse to a point in `steps` moves. */
    movePointer: (x: number, y: number, steps: number) => Promise<void>;
    /** Defined in vite.config.ts. Turns the wheel where the mouse is. */
    wheelPointer: (deltaY: number) => Promise<void>;
    /** Defined in vite.config.ts. Presses and releases the primary button where the mouse is. */
    pressPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Presses the primary button where the mouse is, and holds it. */
    holdPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Releases the primary button where the mouse is. */
    releasePointer: () => Promise<void>;
    /** Defined in vite.config.ts. Presses at `from`, moves to `to` in `steps` moves, releases. */
    dragPointer: (
      from: { readonly x: number; readonly y: number },
      to: { readonly x: number; readonly y: number },
      steps: number,
    ) => Promise<void>;
  }
}

// Playwright's mouse outlives each test, so whatever the next test mounts under its last position
// starts hovered. Before each test, not after: a timed-out test can still move it afterwards.
beforeEach(async () => {
  await commands.resetPointer();
});
