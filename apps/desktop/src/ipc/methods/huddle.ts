import { DesktopHuddleMediaDevice, DesktopHuddleScreens } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { answerDisplayMedia, type DisplayMediaAnswer } from "../../huddle/displayMedia.ts";
import { requestMacScreenCapturePermission } from "../../snapShot/DesktopSnapShot.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const THUMBNAIL_SIZE = { width: 320, height: 180 };
/** The page asks for the screen in the same moment that it picked one. */
const PICKED_FOR = "10 seconds";

/** Asks macOS once for the microphone or camera; it lists an app in its settings only after that. */
export const requestHuddleMediaAccess = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HUDDLE_MEDIA_ACCESS_CHANNEL,
  payload: DesktopHuddleMediaDevice,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.huddle.requestMediaAccess")(function* (device) {
    if ((yield* HostProcess.Platform) !== "darwin") return true;
    const status = Electron.systemPreferences.getMediaAccessStatus(device);
    if (status !== "not-determined") return status === "granted";
    return yield* Effect.promise(() =>
      Electron.systemPreferences.askForMediaAccess(device).catch(() => false),
    );
  }),
});

export const listHuddleScreens = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HUDDLE_SCREENS_CHANNEL,
  payload: Schema.Undefined,
  result: DesktopHuddleScreens,
  handler: Effect.fn("desktop.ipc.huddle.listScreens")(function* () {
    if ((yield* HostProcess.Platform) === "darwin") {
      // Without it every window is blank. This also opens the right page in System Settings.
      const refusal = yield* Effect.promise(requestMacScreenCapturePermission);
      if (refusal !== null) return { isAllowed: false, sources: [] };
    }
    const sources = yield* Effect.promise(() =>
      Electron.desktopCapturer
        .getSources({ types: ["screen", "window"], thumbnailSize: THUMBNAIL_SIZE })
        .catch(() => []),
    );
    return {
      isAllowed: true,
      sources: sources.map(({ id, name, thumbnail }) => ({
        id,
        name,
        thumbnail: thumbnail.isEmpty()
          ? null
          : `data:image/jpeg;base64,${thumbnail.toJPEG(70).toString("base64")}`,
      })),
    };
  }),
});

interface Picked {
  readonly id: string;
  readonly frameTreeNodeId: number;
}
let picked: Picked | null = null;

const answerPicked: DisplayMediaAnswer = (request) => {
  const source = picked;
  if (!source || request.frame?.frameTreeNodeId !== source.frameTreeNodeId) return null;
  picked = null;
  return { video: { id: source.id, name: "" } };
};

/** The page's next `getDisplayMedia` gets this screen or window. */
export const pickHuddleScreen = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HUDDLE_PICK_SCREEN_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.huddle.pickScreen")(function* (id, event) {
    const contents = event && Electron.webContents.fromId(event.sender.id);
    if (!contents) return;
    answerDisplayMedia(contents.session, answerPicked);
    const next: Picked = {
      id,
      frameTreeNodeId: contents.mainFrame.frameTreeNodeId,
    };
    picked = next;
    yield* Effect.sleep(PICKED_FOR).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (picked === next) picked = null;
        }),
      ),
      Effect.forkDetach,
    );
  }),
});
