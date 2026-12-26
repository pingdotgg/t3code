import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  directories: new Set<string>(),
  deleted: vi.fn(),
  download: vi.fn(),
  copy: vi.fn(),
  share: vi.fn(),
  shareFromSource: vi.fn(),
  available: vi.fn(),
  open: vi.fn(),
  uuid: vi.fn(),
  beginBackground: vi.fn(),
  endBackground: vi.fn(),
  platform: { OS: "android" },
  createTask: vi.fn(),
}));

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;

    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }

    get name(): string {
      return this.uri.split("/").at(-1)!;
    }

    get exists(): boolean {
      return mocks.directories.has(this.uri);
    }

    create(): void {
      mocks.directories.add(this.uri);
    }

    list(): Directory[] {
      const prefix = `${this.uri}/`;
      return [...mocks.directories]
        .filter((uri) => uri.startsWith(prefix) && !uri.slice(prefix.length).includes("/"))
        .map((uri) => new Directory(uri));
    }

    delete(): void {
      mocks.deleted(this.uri);
      mocks.directories.delete(this.uri);
    }
  }

  class File {
    static downloadFileAsync = mocks.download;
    static createDownloadTask = mocks.createTask;
    readonly uri: string;

    constructor(source: Directory | string, name?: string) {
      this.uri = typeof source === "string" ? source : `${source.uri}/${encodeURIComponent(name!)}`;
    }

    async copy(destination: File): Promise<void> {
      await mocks.copy(this.uri, destination.uri);
    }
  }

  return { Directory, File, Paths: { cache: "file:///cache" } };
});

vi.mock("expo", () => ({
  requireNativeModule: (name: string) =>
    name === "T3BackgroundDownloads"
      ? { begin: mocks.beginBackground, end: mocks.endBackground }
      : { openFile: mocks.open },
}));
vi.mock("react-native", () => ({ Platform: mocks.platform }));

vi.mock("expo-sharing", () => ({
  isAvailableAsync: mocks.available,
  shareAsync: mocks.share,
}));

vi.mock("./uuid", () => ({ uuidv4: mocks.uuid }));
vi.mock("./shareFileFromSource", () => ({ shareFileFromSource: mocks.shareFromSource }));

import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
  shareLocalAttachment,
} from "./attachmentDownload";
import { isForegroundHandoffActive } from "./foreground-handoff";

const NOW = 1_787_990_400_000;
const input = {
  url: "https://chosen-environment.example/api/assets/signed-token/report.pdf",
  attachment: { name: "report.pdf", mimeType: "application/pdf" },
};

beforeEach(() => {
  mocks.open.mockReset();
  mocks.open.mockResolvedValue(undefined);
  mocks.directories.clear();
  mocks.deleted.mockReset();
  mocks.download.mockReset();
  mocks.copy.mockReset();
  mocks.share.mockReset();
  mocks.shareFromSource.mockReset();
  mocks.available.mockReset();
  mocks.uuid.mockReset();
  mocks.platform.OS = "android";
  mocks.createTask.mockReset();
  mocks.beginBackground.mockReset().mockResolvedValue(7);
  mocks.endBackground.mockReset().mockResolvedValue(undefined);
  mocks.download.mockImplementation(async (_url: string, file: { uri: string }) => file);
  mocks.copy.mockResolvedValue(undefined);
  mocks.share.mockResolvedValue(undefined);
  mocks.shareFromSource.mockResolvedValue(undefined);
  mocks.available.mockResolvedValue(true);
  let sequence = 0;
  mocks.uuid.mockImplementation(
    () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  );
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
  expect(isForegroundHandoffActive()).toBe(false);
});

describe("downloadAndShareAttachment", () => {
  it("downloads the chosen environment's signed URL and shares the local file", async () => {
    const controller = new AbortController();
    await downloadAndShareAttachment({ ...input, signal: controller.signal });

    expect(mocks.download).toHaveBeenCalledWith(
      input.url,
      expect.objectContaining({ uri: expect.stringMatching(/\/report\.pdf$/) }),
      { signal: controller.signal },
    );
    expect(mocks.share).toHaveBeenCalledWith(
      expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
      {
        mimeType: "application/pdf",
        dialogTitle: "report.pdf",
      },
    );
    expect(mocks.deleted).not.toHaveBeenCalled();
  });

  it.each([
    ["../../résumé.pdf", "application/pdf", "résumé.pdf"],
    ["Generated clip", "video/mp4", "Generated clip.mp4"],
  ])("uses a safe basename for %j (%s)", async (name, mimeType, expected) => {
    await downloadAndShareAttachment({
      ...input,
      attachment: { name, mimeType },
      signal: new AbortController().signal,
    });
    const file = mocks.download.mock.calls[0]![1] as { uri: string };
    expect(decodeURIComponent(file.uri.split("/").at(-1)!)).toBe(expected);
  });
});

describe("attachment preview files", () => {
  it("downloads for playback without requiring a share sheet and removes the file on close", async () => {
    mocks.available.mockResolvedValue(false);
    const file = await downloadAttachmentForPreview({
      ...input,
      signal: new AbortController().signal,
    });
    expect(file?.uri.endsWith("/report.pdf")).toBe(true);
    expect(mocks.available).not.toHaveBeenCalled();
    expect(mocks.deleted).not.toHaveBeenCalled();
    file?.dispose();
    file?.dispose();
    expect(mocks.deleted).toHaveBeenCalledTimes(1);
  });

  it("ends the background download when the file is disposed or the download fails", async () => {
    const request = { ...input, signal: new AbortController().signal, background: true };
    const file = await downloadAttachmentForPreview(request);
    expect(mocks.beginBackground).toHaveBeenCalledBefore(mocks.download);
    expect(mocks.endBackground).not.toHaveBeenCalled();
    file?.dispose();
    expect(mocks.endBackground.mock.calls).toEqual([[7]]);

    mocks.download.mockRejectedValueOnce(new Error("offline"));
    await expect(downloadAttachmentForPreview(request)).rejects.toThrow("Could not download");
    expect(mocks.endBackground).toHaveBeenCalledTimes(2);
  });

  it("holds an iOS background session until the file is disposed, and stops after an hour", async () => {
    vi.useFakeTimers();
    try {
      mocks.platform.OS = "ios";
      const pending = Promise.withResolvers<void>();
      const task = {
        downloadAsync: vi.fn(async () => {}),
        cancel: vi.fn(() => pending.reject(new Error("cancelled"))),
        acknowledgeBackgroundCompletionAsync: vi.fn(async () => {}),
      };
      mocks.createTask.mockReturnValue(task);
      const request = { ...input, signal: new AbortController().signal, background: true };

      const file = await downloadAttachmentForPreview(request);
      expect(mocks.download).not.toHaveBeenCalled();
      expect(task.acknowledgeBackgroundCompletionAsync).not.toHaveBeenCalled();
      file?.dispose();
      expect(task.acknowledgeBackgroundCompletionAsync).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);

      task.downloadAsync.mockReturnValueOnce(pending.promise);
      const failed = expect(downloadAttachmentForPreview(request)).rejects.toThrow(
        "Could not download",
      );
      await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
      await failed;
      expect(task.cancel).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("copies a local original before sharing without downloading or deleting the source", async () => {
    const uri = "file:///documents/draft/report.pdf";
    await shareLocalAttachment({
      uri,
      attachment: input.attachment,
      signal: new AbortController().signal,
    });
    expect(mocks.copy).toHaveBeenCalledWith(
      uri,
      expect.stringMatching(/^file:\/\/\/cache\/.+\/report\.pdf$/),
    );
    expect(mocks.share).toHaveBeenCalledWith(mocks.copy.mock.calls[0]![1], expect.any(Object));
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.deleted).not.toHaveBeenCalled();
  });
});
