import {
  DesktopRecordingSourceSchema,
  DesktopRecordingSourcesInputSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { toRecordingSources } from "../../window/recordingSources.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const THUMBNAIL_SIZE = { width: 320, height: 180 } as const;

class RecordingSourcesError extends Schema.TaggedError<RecordingSourcesError>()(
  "RecordingSourcesError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not list screens and windows to record.";
  }
}

const getSources = (thumbnails: boolean) =>
  Effect.tryPromise({
    try: () =>
      Electron.desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: thumbnails ? THUMBNAIL_SIZE : { width: 0, height: 0 },
        fetchWindowIcons: !thumbnails,
      }),
    catch: (cause) => new RecordingSourcesError({ cause }),
  });

export const listRecordingSources = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_RECORDING_SOURCES_CHANNEL,
  payload: DesktopRecordingSourcesInputSchema,
  result: Schema.Array(DesktopRecordingSourceSchema),
  handler: Effect.fn("desktop.ipc.screenRecording.listSources")(function* ({ thumbnailIds }) {
    // Capturing previews costs a frame per source, so the list and the previews are separate calls.
    const sources = yield* getSources(false);
    const wanted = new Set(thumbnailIds);
    const previews = new Map<string, string>();
    if (wanted.size > 0) {
      for (const source of yield* getSources(true)) {
        if (wanted.has(source.id) && !source.thumbnail.isEmpty()) {
          previews.set(
            source.id,
            `data:image/jpeg;base64,${source.thumbnail.toJPEG(70).toString("base64")}`,
          );
        }
      }
    }
    return toRecordingSources({
      sources,
      previews,
      primaryDisplayId: String(Electron.screen.getPrimaryDisplay().id),
      displayLabels: new Map(
        Electron.screen.getAllDisplays().map((display) => [String(display.id), display.label]),
      ),
      ownWindowIds: new Set(
        Electron.BrowserWindow.getAllWindows().map((window) => window.getMediaSourceId()),
      ),
    });
  }),
});
