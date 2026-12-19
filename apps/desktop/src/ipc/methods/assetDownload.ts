// oxlint-disable effecttsgo/global-timers -- The download start deadline is a Promise timeout outside an Effect fiber.

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const ASSET_PATH_PREFIX = "/api/assets/";
export const DESKTOP_ASSET_DOWNLOAD_START_TIMEOUT_MS = 30_000;

export const DesktopAssetDownloadResultSchema = Schema.Literals(["saved", "cancelled"]);
export type DesktopAssetDownloadResult = typeof DesktopAssetDownloadResultSchema.Type;

export const DesktopAssetDownloadInputSchema = Schema.Struct({
  url: Schema.String,
  fileName: Schema.String,
  dedupeKey: Schema.String,
});
export type DesktopAssetDownloadInput = typeof DesktopAssetDownloadInputSchema.Type;

// No URL field: asset URLs carry signed tokens.
class AssetDownloadError extends Schema.TaggedError<AssetDownloadError>()("AssetDownloadError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export function isDesktopAssetDownloadUrl(url: string): boolean {
  const parsed = URL.parse(url);
  if (parsed === null) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  return (
    parsed.pathname.startsWith(ASSET_PATH_PREFIX) &&
    parsed.pathname.length > ASSET_PATH_PREFIX.length
  );
}

export function desktopAssetDownloadFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/).at(-1)?.trim() ?? "";
  return base === "" || base === "." || base === ".." ? "download" : base;
}

export function desktopAssetDownloadDefaultPath(downloadsPath: string, fileName: string): string {
  const directory = downloadsPath.replace(/[\\/]+$/, "");
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";
  return `${directory}${separator}${desktopAssetDownloadFileName(fileName)}`;
}

function downloadUrlKey(url: string): string {
  return URL.parse(url)?.href ?? url;
}

const isAssetDownloadError = Schema.is(AssetDownloadError);

function downloadItemMatches(
  item: { readonly getURL: () => string; readonly getURLChain: () => ReadonlyArray<string> },
  url: string,
) {
  const key = downloadUrlKey(url);
  if (downloadUrlKey(item.getURL()) === key) return true;
  return item.getURLChain().some((entry) => downloadUrlKey(entry) === key);
}

export interface DesktopAssetDownloadWindow {
  readonly isDestroyed: () => boolean;
  readonly setProgressBar: (progress: number) => void;
}

export interface DesktopAssetDownloadItem {
  readonly getURL: () => string;
  readonly getURLChain: () => ReadonlyArray<string>;
  readonly setSavePath: (path: string) => void;
  readonly getReceivedBytes: () => number;
  readonly getTotalBytes: () => number;
  readonly cancel: () => void;
  readonly on: (event: "updated", listener: () => void) => void;
  readonly once: (event: "done", listener: (event: unknown, state: string) => void) => void;
}

export interface DesktopAssetDownloadSession {
  readonly on: (
    event: "will-download",
    listener: (event: unknown, item: DesktopAssetDownloadItem) => void,
  ) => void;
}

export interface DesktopAssetDownloadContents {
  readonly session: DesktopAssetDownloadSession;
  readonly downloadURL: (url: string) => void;
}

export interface DesktopAssetDownloadDeps {
  readonly showSaveDialog: (
    window: DesktopAssetDownloadWindow,
    options: { readonly defaultPath: string },
  ) => Promise<{ readonly canceled: boolean; readonly filePath?: string }>;
  readonly getDownloadsPath: () => string;
  readonly scheduleTimeout: (callback: () => void, ms: number) => () => void;
}

interface PendingDownload {
  readonly dedupeKey: string;
  readonly url: string;
  readonly savePath: string;
  readonly window: DesktopAssetDownloadWindow;
  readonly resolve: (result: DesktopAssetDownloadResult) => void;
  readonly reject: (cause: unknown) => void;
  cancelStartTimeout: (() => void) | undefined;
}

export function makeDesktopAssetDownloader(deps: DesktopAssetDownloadDeps) {
  const inFlight = new Map<string, Promise<DesktopAssetDownloadResult>>();
  const pending = new Map<string, PendingDownload>();
  const activeSavePaths = new Set<string>();
  const abandonedUrls = new Set<string>();
  const sessions = new WeakSet<DesktopAssetDownloadSession>();
  const activeItems = new WeakMap<DesktopAssetDownloadWindow, Set<DesktopAssetDownloadItem>>();

  const itemsFor = (window: DesktopAssetDownloadWindow) => {
    const existing = activeItems.get(window);
    if (existing !== undefined) return existing;
    const created = new Set<DesktopAssetDownloadItem>();
    activeItems.set(window, created);
    return created;
  };

  const clearProgressIfIdle = (window: DesktopAssetDownloadWindow) => {
    if (window.isDestroyed()) return;
    if ((activeItems.get(window)?.size ?? 0) === 0) window.setProgressBar(-1);
  };

  const finishPending = (job: PendingDownload) => {
    job.cancelStartTimeout?.();
    pending.delete(job.dedupeKey);
    activeSavePaths.delete(job.savePath);
  };

  const attachSession = (session: DesktopAssetDownloadSession) => {
    if (sessions.has(session)) return;
    sessions.add(session);
    session.on("will-download", (_event, item) => {
      const job = [...pending.values()].find((candidate) =>
        downloadItemMatches(item, candidate.url),
      );
      if (job === undefined) {
        const abandoned = [...abandonedUrls].find((url) => downloadItemMatches(item, url));
        if (abandoned !== undefined) {
          abandonedUrls.delete(abandoned);
          item.cancel();
        }
        return;
      }
      job.cancelStartTimeout?.();
      job.cancelStartTimeout = undefined;
      abandonedUrls.delete(downloadUrlKey(job.url));
      item.setSavePath(job.savePath);
      itemsFor(job.window).add(item);
      item.on("updated", () => {
        if (job.window.isDestroyed()) return;
        const total = item.getTotalBytes();
        if (total > 0) job.window.setProgressBar(item.getReceivedBytes() / total);
      });
      item.once("done", (_doneEvent, state) => {
        itemsFor(job.window).delete(item);
        finishPending(job);
        clearProgressIfIdle(job.window);
        if (state === "completed") job.resolve("saved");
        else if (state === "cancelled") job.resolve("cancelled");
        else job.reject(new AssetDownloadError({ message: "The file could not be saved." }));
      });
    });
  };

  const download = (
    contents: DesktopAssetDownloadContents,
    window: DesktopAssetDownloadWindow,
    input: DesktopAssetDownloadInput,
  ): Promise<DesktopAssetDownloadResult> => {
    if (!isDesktopAssetDownloadUrl(input.url) || input.dedupeKey.trim() === "") {
      return Promise.reject(new AssetDownloadError({ message: "The file could not be saved." }));
    }
    const existing = inFlight.get(input.dedupeKey);
    if (existing !== undefined) return existing;

    const work = (async () => {
      const fileName = desktopAssetDownloadFileName(input.fileName);
      const choice = await deps.showSaveDialog(window, {
        defaultPath: desktopAssetDownloadDefaultPath(deps.getDownloadsPath(), fileName),
      });
      const savePath = choice.filePath;
      if (choice.canceled || savePath === undefined || savePath === "") {
        return "cancelled" as const;
      }
      if (activeSavePaths.has(savePath)) {
        throw new AssetDownloadError({ message: "The file could not be saved." });
      }
      attachSession(contents.session);
      activeSavePaths.add(savePath);
      return await new Promise<DesktopAssetDownloadResult>((resolve, reject) => {
        const job: PendingDownload = {
          dedupeKey: input.dedupeKey,
          url: input.url,
          savePath,
          window,
          resolve,
          reject,
          cancelStartTimeout: undefined,
        };
        pending.set(input.dedupeKey, job);
        job.cancelStartTimeout = deps.scheduleTimeout(() => {
          if (pending.get(input.dedupeKey) !== job) return;
          finishPending(job);
          abandonedUrls.add(downloadUrlKey(job.url));
          clearProgressIfIdle(window);
          reject(new AssetDownloadError({ message: "The file could not be saved." }));
        }, DESKTOP_ASSET_DOWNLOAD_START_TIMEOUT_MS);
        try {
          contents.downloadURL(input.url);
        } catch (cause) {
          finishPending(job);
          reject(cause);
        }
      });
    })();

    inFlight.set(input.dedupeKey, work);
    return work.finally(() => {
      inFlight.delete(input.dedupeKey);
    });
  };

  return { download };
}

const desktopAssetDownloader = makeDesktopAssetDownloader({
  showSaveDialog: (window, options) =>
    Electron.dialog.showSaveDialog(window as Electron.BrowserWindow, {
      defaultPath: options.defaultPath,
    }),
  getDownloadsPath: () => Electron.app.getPath("downloads"),
  scheduleTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
});

function downloadContents(sender: DesktopIpc.DesktopIpcInvokeEvent["sender"]) {
  const contents = sender as Partial<Electron.WebContents>;
  if (typeof contents.downloadURL !== "function" || contents.session === undefined) {
    return undefined;
  }
  return contents as Electron.WebContents;
}

export const downloadAsset = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DOWNLOAD_ASSET_CHANNEL,
  payload: DesktopAssetDownloadInputSchema,
  result: DesktopAssetDownloadResultSchema,
  handler: Effect.fn("desktop.ipc.assetDownload.downloadAsset")(function* (input, event) {
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (
      event === undefined ||
      Option.isNone(window) ||
      window.value.webContents.id !== event.sender.id ||
      window.value.isDestroyed() ||
      !isDesktopAssetDownloadUrl(input.url)
    ) {
      return yield* new AssetDownloadError({ message: "The file could not be saved." });
    }
    const contents = downloadContents(event.sender);
    if (contents === undefined) {
      return yield* new AssetDownloadError({ message: "The file could not be saved." });
    }
    return yield* Effect.tryPromise({
      try: () => desktopAssetDownloader.download(contents, window.value, input),
      catch: (cause) =>
        isAssetDownloadError(cause)
          ? cause
          : new AssetDownloadError({ message: "The file could not be saved.", cause }),
    });
  }),
});
