import * as Effect from "effect/Effect";
import type * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import type * as ElectronDialog from "./ElectronDialog.ts";

/**
 * Asks whether to leave a page that blocks its unload. Synchronous, because Electron drops the
 * unload unless `will-prevent-unload` prevents the default before it returns.
 */
export const confirmLeavePage = (
  dialog: ElectronDialog.ElectronDialog["Service"],
  platform: NodeJS.Platform,
  owner: Electron.BrowserWindow | undefined,
): Effect.Effect<boolean> =>
  dialog
    .showMessageBoxSync(
      {
        type: "question",
        buttons: [
          m(msg({ context: "button, leaves a page with unsaved changes" })`Leave`),
          m(msg({ context: "button, stays on a page with unsaved changes" })`Stay`),
        ],
        defaultId: 0,
        cancelId: 1,
        message: m(msg("Leave this page?")),
        detail: m(msg("Changes you made may not be saved.")),
      },
      // A box owned by the host window took no mouse input on Windows.
      platform === "win32" ? undefined : owner,
    )
    .pipe(
      Effect.map((response) => response === 0),
      Effect.orElseSucceed(() => false),
    );
