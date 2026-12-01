import {
  ConfigureExternalFileApp,
  ExternalFileAppResult,
  ExternalFileApps,
  OpenExternalFileApp,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { m } from "../../i18n/messages.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import { isExternalFileAppPath, launchExternalFileApp } from "../../shell/ExternalFileApps.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class InvalidExternalFileAppError extends Schema.TaggedError<InvalidExternalFileAppError>()(
  "InvalidExternalFileAppError",
  { message: Schema.String },
) {}

export const getExternalFileApps = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_EXTERNAL_FILE_APPS_CHANNEL,
  payload: Schema.Void,
  result: ExternalFileApps,
  handler: Effect.fn("desktop.ipc.externalFileApps.get")(function* () {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return (yield* settings.get).externalFileApps;
  }),
});

export const configureExternalFileApp = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONFIGURE_EXTERNAL_FILE_APP_CHANNEL,
  payload: ConfigureExternalFileApp,
  result: Schema.NullOr(ExternalFileApps),
  handler: Effect.fn("desktop.ipc.externalFileApps.configure")(function* ({ extension, reset }) {
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    if (reset) {
      return (yield* settings.setExternalFileApp(extension, null)).settings.externalFileApps;
    }

    const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const dialog = yield* ElectronDialog.ElectronDialog;
    const windows = yield* ElectronWindow.ElectronWindow;
    const current = (yield* settings.get).externalFileApps;
    const [selected] = yield* dialog.pickFiles({
      owner: yield* windows.focusedMainOrFirst,
      defaultPath: Option.fromNullishOr(
        extension === null ? current.fileManager : current.byExtension[extension],
      ),
      multiple: false,
      filters:
        platform === "win32" || platform === "darwin"
          ? [{ name: m(msg("Applications")), extensions: [platform === "win32" ? "exe" : "app"] }]
          : [],
    });
    if (selected === undefined) return null;
    if (!isExternalFileAppPath(platform, selected)) {
      return yield* new InvalidExternalFileAppError({
        message: m(msg("Select an installed application.")),
      });
    }
    return (yield* settings.setExternalFileApp(extension, selected)).settings.externalFileApps;
  }),
});

export const openExternalFileApp = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_EXTERNAL_FILE_APP_CHANNEL,
  payload: OpenExternalFileApp,
  result: ExternalFileAppResult,
  handler: Effect.fn("desktop.ipc.externalFileApps.open")(function* (request) {
    const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const { externalFileApps } = yield* settings.get;
    return yield* Effect.promise(() => launchExternalFileApp(platform, externalFileApps, request));
  }),
});
