import { assert, describe, it } from "@effect/vitest";

import {
  DESKTOP_ASSET_DOWNLOAD_START_TIMEOUT_MS,
  desktopAssetDownloadDefaultPath,
  desktopAssetDownloadFileName,
  isDesktopAssetDownloadUrl,
  makeDesktopAssetDownloader,
  type DesktopAssetDownloadItem,
  type DesktopAssetDownloadSession,
} from "./assetDownload.ts";

describe("isDesktopAssetDownloadUrl", () => {
  it.each([
    ["https://relay.example/api/assets/signed-token/clip.mp4", true],
    ["http://127.0.0.1:3773/api/assets/signed-token/notes.pdf?download=1", true],
    ["https://example.com/api/assets/token/file.bin", true],
    ["https://example.com/api/other/token/file.bin", false],
    ["https://example.com/api/assets/", false],
    ["https://user:pass@example.com/api/assets/token/file.bin", false],
    ["file:///tmp/api/assets/token/file.bin", false],
    ["blob:https://example.com/abc", false],
    ["t3code://app/api/assets/token/file.bin", false],
    ["not a url", false],
  ] as const)("accepts only http(s) /api/assets/ URLs: %s", (url, allowed) => {
    assert.strictEqual(isDesktopAssetDownloadUrl(url), allowed);
  });
});

describe("desktopAssetDownloadFileName", () => {
  it("keeps the basename and falls back when the name is empty", () => {
    assert.strictEqual(desktopAssetDownloadFileName("folder/clip.mp4"), "clip.mp4");
    assert.strictEqual(desktopAssetDownloadFileName("..\\secret.txt"), "secret.txt");
    assert.strictEqual(desktopAssetDownloadFileName("   "), "download");
  });
});

function makeItem(url: string) {
  const listeners = {
    updated: [] as Array<() => void>,
    done: [] as Array<(event: unknown, state: string) => void>,
  };
  let savePath: string | undefined;
  let cancelled = false;
  const item: DesktopAssetDownloadItem & {
    savePath: () => string | undefined;
    cancelled: () => boolean;
  } = {
    getURL: () => url,
    getURLChain: () => [url],
    setSavePath: (path) => {
      savePath = path;
    },
    getReceivedBytes: () => 5,
    getTotalBytes: () => 10,
    cancel: () => {
      cancelled = true;
    },
    on: (_event, listener) => {
      listeners.updated.push(listener);
    },
    once: (_event, listener) => {
      listeners.done.push(listener);
    },
    savePath: () => savePath,
    cancelled: () => cancelled,
  };
  return { item, listeners };
}

const downloadsPath = "/tmp/Downloads";

function makeDownloader(
  showSaveDialog: (
    window: { isDestroyed: () => boolean; setProgressBar: (progress: number) => void },
    options: { defaultPath: string },
  ) => Promise<{ canceled: boolean; filePath?: string }>,
) {
  const timeouts: Array<{ callback: () => void; ms: number; cancelled: boolean }> = [];
  const downloader = makeDesktopAssetDownloader({
    showSaveDialog,
    getDownloadsPath: () => downloadsPath,
    scheduleTimeout: (callback, ms) => {
      const entry = { callback, ms, cancelled: false };
      timeouts.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });
  return { downloader, timeouts };
}

describe("makeDesktopAssetDownloader", () => {
  it("opens Save As on the parent window and streams through downloadURL", async () => {
    const dialogs: Array<{ defaultPath: string }> = [];
    const downloads: string[] = [];
    let willDownload: ((event: unknown, item: DesktopAssetDownloadItem) => void) | undefined;
    const session: DesktopAssetDownloadSession = {
      on: (_event, listener) => {
        willDownload = listener;
      },
    };
    const window = {
      destroyed: false,
      progress: [] as number[],
      isDestroyed() {
        return this.destroyed;
      },
      setProgressBar(progress: number) {
        this.progress.push(progress);
      },
    };
    const { downloader } = makeDownloader(async (_window, options) => {
      dialogs.push(options);
      return { canceled: false, filePath: "/tmp/clip.mp4" };
    });
    const url = "https://relay.example/api/assets/signed-token/clip.mp4";
    const pending = downloader.download(
      {
        session,
        downloadURL: (next) => {
          downloads.push(next);
        },
      },
      window,
      { url, fileName: "videos/clip.mp4", dedupeKey: "env:clip" },
    );

    await Promise.resolve();
    assert.deepEqual(dialogs, [
      { defaultPath: desktopAssetDownloadDefaultPath(downloadsPath, "clip.mp4") },
    ]);
    assert.deepEqual(downloads, [url]);

    const { item, listeners } = makeItem(url);
    willDownload?.({}, item);
    assert.strictEqual(item.savePath(), "/tmp/clip.mp4");
    listeners.updated[0]?.();
    listeners.done[0]?.({}, "completed");

    assert.strictEqual(await pending, "saved");
    assert.deepEqual(window.progress, [0.5, -1]);
  });

  it("does not start a download when Save As is cancelled", async () => {
    const downloads: string[] = [];
    const { downloader } = makeDownloader(async () => ({ canceled: true }));
    const result = await downloader.download(
      {
        session: { on: () => undefined },
        downloadURL: (url) => {
          downloads.push(url);
        },
      },
      {
        isDestroyed: () => false,
        setProgressBar: () => undefined,
      },
      {
        url: "http://127.0.0.1:3773/api/assets/signed-token/clip.mp4",
        fileName: "clip.mp4",
        dedupeKey: "env:clip",
      },
    );
    assert.strictEqual(result, "cancelled");
    assert.deepEqual(downloads, []);
  });

  it("ignores will-download events that this saver did not start", async () => {
    let willDownload: ((event: unknown, item: DesktopAssetDownloadItem) => void) | undefined;
    const session: DesktopAssetDownloadSession = {
      on: (_event, listener) => {
        willDownload = listener;
      },
    };
    const { downloader } = makeDownloader(async () => ({
      canceled: false,
      filePath: "/tmp/clip.mp4",
    }));
    const url = "https://relay.example/api/assets/signed-token/clip.mp4";
    const pending = downloader.download(
      { session, downloadURL: () => undefined },
      { isDestroyed: () => false, setProgressBar: () => undefined },
      { url, fileName: "clip.mp4", dedupeKey: "env:clip" },
    );
    await Promise.resolve();

    const other = makeItem("blob:t3code://app/download");
    willDownload?.({}, other.item);
    assert.strictEqual(other.item.savePath(), undefined);

    const ours = makeItem(url);
    willDownload?.({}, ours.item);
    ours.listeners.done[0]?.({}, "completed");
    assert.strictEqual(await pending, "saved");
  });

  it("deduplicates concurrent saves that share a dedupeKey across reminted URLs", async () => {
    let dialogs = 0;
    let releaseDialog: ((value: { canceled: boolean; filePath?: string }) => void) | undefined;
    const downloads: string[] = [];
    let willDownload: ((event: unknown, item: DesktopAssetDownloadItem) => void) | undefined;
    const session: DesktopAssetDownloadSession = {
      on: (_event, listener) => {
        willDownload = listener;
      },
    };
    const { downloader } = makeDownloader(() => {
      dialogs += 1;
      return new Promise((resolve) => {
        releaseDialog = resolve;
      });
    });
    const contents = {
      session,
      downloadURL: (url: string) => {
        downloads.push(url);
      },
    };
    const window = { isDestroyed: () => false, setProgressBar: () => undefined };
    const first = downloader.download(contents, window, {
      url: "https://relay.example/api/assets/token-a/clip.mp4",
      fileName: "clip.mp4",
      dedupeKey: "env:thread:clip.mp4",
    });
    const second = downloader.download(contents, window, {
      url: "https://relay.example/api/assets/token-b/clip.mp4",
      fileName: "clip.mp4",
      dedupeKey: "env:thread:clip.mp4",
    });
    assert.strictEqual(dialogs, 1);
    releaseDialog?.({ canceled: false, filePath: "/tmp/clip.mp4" });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(downloads, ["https://relay.example/api/assets/token-a/clip.mp4"]);

    const { item, listeners } = makeItem("https://relay.example/api/assets/token-a/clip.mp4");
    willDownload?.({}, item);
    listeners.done[0]?.({}, "completed");
    assert.deepEqual(await Promise.all([first, second]), ["saved", "saved"]);
  });

  it("rejects and forgets a download that never starts", async () => {
    const { downloader, timeouts } = makeDownloader(async () => ({
      canceled: false,
      filePath: "/tmp/clip.mp4",
    }));
    let willDownload: ((event: unknown, item: DesktopAssetDownloadItem) => void) | undefined;
    const session: DesktopAssetDownloadSession = {
      on: (_event, listener) => {
        willDownload = listener;
      },
    };
    const pending = downloader.download(
      { session, downloadURL: () => undefined },
      { isDestroyed: () => false, setProgressBar: () => undefined },
      {
        url: "https://relay.example/api/assets/signed-token/clip.mp4",
        fileName: "clip.mp4",
        dedupeKey: "env:clip",
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(timeouts[0]?.ms, DESKTOP_ASSET_DOWNLOAD_START_TIMEOUT_MS);
    timeouts[0]?.callback();
    let timedOut = false;
    try {
      await pending;
    } catch {
      timedOut = true;
    }
    assert.isTrue(timedOut);

    const late = makeItem("https://relay.example/api/assets/signed-token/clip.mp4");
    willDownload?.({}, late.item);
    assert.strictEqual(late.item.savePath(), undefined);
    assert.isTrue(late.item.cancelled());
  });

  it("keeps the taskbar progress bar while another download is still active", async () => {
    let willDownload: ((event: unknown, item: DesktopAssetDownloadItem) => void) | undefined;
    const session: DesktopAssetDownloadSession = {
      on: (_event, listener) => {
        willDownload = listener;
      },
    };
    const window = {
      progress: [] as number[],
      isDestroyed: () => false,
      setProgressBar(progress: number) {
        this.progress.push(progress);
      },
    };
    const { downloader } = makeDownloader(async (_window, options) => ({
      canceled: false,
      filePath: options.defaultPath,
    }));
    const contents = { session, downloadURL: () => undefined };
    const first = downloader.download(contents, window, {
      url: "https://relay.example/api/assets/token-a/a.mp4",
      fileName: "a.mp4",
      dedupeKey: "env:a",
    });
    const second = downloader.download(contents, window, {
      url: "https://relay.example/api/assets/token-b/b.mp4",
      fileName: "b.mp4",
      dedupeKey: "env:b",
    });
    await Promise.resolve();
    await Promise.resolve();

    const firstItem = makeItem("https://relay.example/api/assets/token-a/a.mp4");
    const secondItem = makeItem("https://relay.example/api/assets/token-b/b.mp4");
    willDownload?.({}, firstItem.item);
    willDownload?.({}, secondItem.item);
    firstItem.listeners.done[0]?.({}, "completed");
    assert.strictEqual(await first, "saved");
    assert.isFalse(window.progress.includes(-1));

    secondItem.listeners.done[0]?.({}, "completed");
    assert.strictEqual(await second, "saved");
    assert.strictEqual(window.progress.at(-1), -1);
  });
});
