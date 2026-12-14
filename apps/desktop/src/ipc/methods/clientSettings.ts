import { ClientSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AlternateDockIcon from "../../electron/AlternateDockIcon.ts";
import { applyLanguage } from "../../i18n/messages.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const installClientSettings = Effect.fn("desktop.ipc.installClientSettings")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const configureDockIcon = yield* AlternateDockIcon.make();
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.GET_CLIENT_SETTINGS_CHANNEL,
      payload: Schema.Void,
      result: Schema.NullOr(ClientSettingsSchema),
      handler: Effect.fn("desktop.ipc.clientSettings.get")(function* () {
        const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
        const settings = Option.getOrNull(yield* clientSettings.get);
        configureDockIcon(settings?.nightSkyDockIcon ?? false);
        return settings;
      }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.SET_CLIENT_SETTINGS_CHANNEL,
      payload: ClientSettingsSchema,
      result: Schema.Void,
      handler: Effect.fn("desktop.ipc.clientSettings.set")(function* (settings) {
        const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
        const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
        yield* clientSettings.set(settings);
        configureDockIcon(settings.nightSkyDockIcon);
        yield* snapShot.configure(settings);
        yield* applyLanguage(settings.language);
      }),
    }),
  );
});
