import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as MediaPause from "../../speech/MediaPause.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const pauseMedia = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PAUSE_MEDIA_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.mediaPause.pause")(function* (_payload, event) {
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    yield* (yield* MediaPause.MediaPause).pause(renderer);
  }),
});

export const resumeMedia = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESUME_MEDIA_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.mediaPause.resume")(function* () {
    yield* (yield* MediaPause.MediaPause).resume;
  }),
});
