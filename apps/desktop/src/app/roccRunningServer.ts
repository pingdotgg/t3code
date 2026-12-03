// rocc fork: when another rocc server (such as a background agent) already owns this home, offer to
// use it as a remote environment instead of quitting. Upstream's desktop already supports a home it
// shares with a background service when the local environment is off (`getHostEnvironmentId`).
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import { msg } from "gt-i18n";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import type { HomeOwner } from "../backend/DesktopHomeOwner.ts";
import { runningServerDetail } from "../backend/roccHomeOwnerMessage.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";

const ROCC_PAIR_COMMAND = "rocc pair --label desktop";

/** Asks to use the running server. True when the app is relaunching without its own server. */
export const offerRunningServer = Effect.fn("rocc.offerRunningServer")(function* (
  owner: Option.Option<HomeOwner>,
) {
  const dialog = yield* ElectronDialog.ElectronDialog;
  const { response } = yield* dialog
    .showMessageBox({
      type: "question",
      title: m(msg("rocc is already running")),
      message: runningServerDetail(owner),
      detail: m(
        msg`The app can use that server instead. It restarts with its own server turned off. Then run \`${{ command: ROCC_PAIR_COMMAND }}\` in a terminal and paste the pairing link into Settings > Connections > Add environment. You only do this once. To run the app's own server again, stop the other server and turn on Settings > Local environment.`,
      ),
      buttons: [m(msg("Use the running server")), m(msg("Quit"))],
      defaultId: 0,
      cancelId: 1,
    })
    .pipe(Effect.orElseSucceed(() => ({ response: 1, checkboxChecked: false })));
  if (response !== 0) {
    yield* (yield* ElectronApp.ElectronApp).quit;
    return false;
  }
  yield* (yield* DesktopAppSettings.DesktopAppSettings).setLocalEnvironmentEnabled(false);
  yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch(
    "rocc: home owned by a running server",
  );
  return true;
});
