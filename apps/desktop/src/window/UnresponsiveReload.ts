import type * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

const RELOAD = 0;
const WAIT = 1;

type AskToReload = (
  window: Electron.BrowserWindow,
  options: Electron.MessageBoxOptions,
) => Promise<Pick<Electron.MessageBoxReturnValue, "response">>;

/**
 * A hung page cannot offer its own way out, so the main process asks. Reloading ends the renderer
 * process, which is the only thing that releases a page blocked in a synchronous call, and
 * `render-process-gone` then loads the app again.
 */
export function offerReloadWhenUnresponsive(
  window: Electron.BrowserWindow,
  ask: AskToReload,
): void {
  let asking: AbortController | undefined;
  const dismiss = () => {
    asking?.abort();
    asking = undefined;
  };
  window.webContents.on("unresponsive", () => {
    if (asking !== undefined || window.isDestroyed()) return;
    const question = new AbortController();
    asking = question;
    void ask(window, {
      type: "warning",
      message: m(msg("T3 Code is not responding")),
      detail: m(
        msg(
          "Reload the window to keep working, or wait for it. Running tasks are not interrupted.",
        ),
      ),
      buttons: [m(msg("Reload")), m(msg({ context: "button, keeps waiting for the app" })`Wait`)],
      // Keys typed at the frozen window land on the box, so they must not reload it.
      defaultId: WAIT,
      cancelId: WAIT,
      noLink: true,
      signal: question.signal,
    }).then(
      ({ response }) => {
        if (asking !== question) return;
        asking = undefined;
        if (response === RELOAD && !window.isDestroyed()) {
          window.webContents.forcefullyCrashRenderer();
        }
      },
      () => {
        if (asking === question) asking = undefined;
      },
    );
  });
  window.webContents.on("responsive", dismiss);
  window.webContents.on("render-process-gone", dismiss);
  window.once("closed", dismiss);
}
