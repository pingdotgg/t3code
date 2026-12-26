import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { clearSocialDockStorageData } from "../../socialDock/Session.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const clearStorageData = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SOCIAL_DOCK_CLEAR_STORAGE_DATA_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: () => Effect.tryPromise(clearSocialDockStorageData),
});
