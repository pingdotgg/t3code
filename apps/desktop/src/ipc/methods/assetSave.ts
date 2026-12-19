import {
  DesktopAssetSaveInputSchema,
  DesktopAssetSaveResultSchema,
  type DesktopAssetSaveResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Electron from "electron";

import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

// No URL field: asset URLs carry signed tokens.
class AssetSaveError extends Schema.TaggedError<AssetSaveError>()("AssetSaveError", {
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.status === undefined
      ? "Failed to save the asset."
      : `Failed to save the asset (HTTP ${this.status}).`;
  }
}

const isAssetSaveError = Schema.is(AssetSaveError);

function isAssetUrl(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    parsed !== null &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.pathname.startsWith("/api/assets/")
  );
}

function saveFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).at(-1)?.trim() ?? "";
  return base === "" || base === "." || base === ".." ? "download" : base;
}

const streamToFile = Effect.fn("desktop.ipc.assetSave.streamToFile")(function* (
  window: Electron.BrowserWindow,
  url: string,
  savePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const response = yield* Effect.tryPromise({
    try: (signal) => window.webContents.session.fetch(url, { signal }),
    catch: (cause) => new AssetSaveError({ cause }),
  });
  const body = response.body;
  if (!response.ok || body === null) {
    yield* Effect.promise(async () => body?.cancel().catch(() => undefined));
    return yield* new AssetSaveError({ status: response.status });
  }
  const total = Number(response.headers.get("content-length") ?? "");
  let received = 0;
  let shownPercent = -1;
  const showProgress = (bytes: number) => {
    received += bytes;
    if (!(total > 0) || window.isDestroyed()) return;
    const percent = Math.min(100, Math.floor((received / total) * 100));
    if (percent === shownPercent) return;
    shownPercent = percent;
    window.setProgressBar(percent / 100);
  };
  // A failed save must not leave a truncated file, or destroy the one the user chose to replace.
  // Created exclusively under a name of its own: the folder is the user's, and so is any file in it.
  const partPath = `${savePath}.${yield* Random.nextIntBetween(0, 0xffffff)}.t3download`;
  yield* fs
    .writeFile(partPath, new Uint8Array(), { flag: "wx" })
    .pipe(Effect.mapError((cause) => new AssetSaveError({ cause })));
  yield* Stream.fromReadableStream({
    evaluate: () => body,
    onError: (cause) => new AssetSaveError({ cause }),
  }).pipe(
    Stream.tap((chunk) => Effect.sync(() => showProgress(chunk.byteLength))),
    Stream.run(fs.sink(partPath)),
    Effect.andThen(fs.rename(partPath, savePath)),
    Effect.mapError((cause) => (isAssetSaveError(cause) ? cause : new AssetSaveError({ cause }))),
    Effect.onError(() => fs.remove(partPath, { force: true }).pipe(Effect.ignore)),
    Effect.ensuring(
      Effect.sync(() => {
        if (!window.isDestroyed()) window.setProgressBar(-1);
      }),
    ),
  );
});

const running = new Map<string, Deferred.Deferred<DesktopAssetSaveResult>>();

// The renderer's own save reads the whole file into a Blob first, which a large file cannot afford.
export const saveAsset = makeIpcMethod({
  channel: IpcChannels.SAVE_ASSET_CHANNEL,
  payload: DesktopAssetSaveInputSchema,
  result: DesktopAssetSaveResultSchema,
  handler: Effect.fn("desktop.ipc.assetSave.saveAsset")(function* (input, event) {
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (
      Option.isNone(window) ||
      event?.sender.id !== window.value.webContents.id ||
      !isAssetUrl(input.url)
    ) {
      return "failed" as const;
    }
    const joined = running.get(input.key);
    if (joined !== undefined) return yield* Deferred.await(joined);
    const result = yield* Deferred.make<DesktopAssetSaveResult>();
    running.set(input.key, result);

    const dialog = yield* ElectronDialog.ElectronDialog;
    const save = Effect.gen(function* () {
      const savePath = yield* dialog.pickSavePath({
        owner: window.value,
        defaultPath: saveFileName(input.fileName),
      });
      if (Option.isNone(savePath)) return "cancelled" as const;
      yield* streamToFile(window.value, input.url, savePath.value);
      return "saved" as const;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("asset save failed", { cause: error }).pipe(Effect.as("failed" as const)),
      ),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          running.delete(input.key);
          Deferred.doneUnsafe(result, exit);
        }),
      ),
    );
    return yield* save;
  }),
});
