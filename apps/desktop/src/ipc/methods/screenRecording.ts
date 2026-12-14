import {
  DesktopRecordingSourceSchema,
  DesktopRecordingSourcesInputSchema,
  type DesktopRecordingSource,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { isWaylandSession } from "../../snapShot/snapShot.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const THUMBNAIL_SIZE = { width: 320, height: 180 } as const;
const APP_ICON_SIZE = 32;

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
    const previews = new Map<string, string>();
    const addPreviews = (
      list: ReadonlyArray<Electron.DesktopCapturerSource>,
      ids: Set<string> | null,
    ) => {
      for (const source of list) {
        if ((ids === null || ids.has(source.id)) && !source.thumbnail.isEmpty()) {
          previews.set(
            source.id,
            `data:image/jpeg;base64,${source.thumbnail.toJPEG(70).toString("base64")}`,
          );
        }
      }
    };
    let sources: ReadonlyArray<Electron.DesktopCapturerSource>;
    if (isWaylandSession(yield* HostProcess.Platform, yield* HostProcess.Environment)) {
      // The portal asks the user to pick a source on every call: ask once, with its preview.
      if (thumbnailIds.length > 0) return [];
      sources = yield* getSources(true);
      addPreviews(sources, null);
    } else {
      // Capturing previews costs a frame per source, so the list and the previews are separate calls.
      sources = yield* getSources(false);
      if (thumbnailIds.length > 0) addPreviews(yield* getSources(true), new Set(thumbnailIds));
    }
    const primaryDisplayId = String(Electron.screen.getPrimaryDisplay().id);
    const displayLabels = new Map(
      Electron.screen.getAllDisplays().map((display) => [String(display.id), display.label]),
    );
    const ownWindowIds = new Set(
      Electron.BrowserWindow.getAllWindows().map((window) => window.getMediaSourceId()),
    );
    // Screens first, the primary one leading; then windows in OS order, this app's own last.
    const screens: DesktopRecordingSource[] = [];
    const windows: DesktopRecordingSource[] = [];
    const ownWindows: DesktopRecordingSource[] = [];
    for (const source of sources) {
      const screen = source.id.startsWith("screen:");
      const icon = source.appIcon && !source.appIcon.isEmpty() ? source.appIcon : null;
      const entry: DesktopRecordingSource = {
        id: source.id,
        kind: screen ? "screen" : "window",
        name: (screen ? displayLabels.get(source.display_id) : undefined) || source.name,
        primary: screen && source.display_id === primaryDisplayId,
        appIconDataUrl: icon
          ? icon.resize({ width: APP_ICON_SIZE, height: APP_ICON_SIZE }).toDataURL()
          : null,
        thumbnailDataUrl: previews.get(source.id) ?? null,
      };
      if (screen) {
        if (entry.primary) screens.unshift(entry);
        else screens.push(entry);
      } else if (ownWindowIds.has(source.id)) ownWindows.push(entry);
      else windows.push(entry);
    }
    return [...screens, ...windows, ...ownWindows];
  }),
});
