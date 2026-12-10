import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  directories: new Set<string>(),
  fileSize: 64,
  modified: new Map<string, number>(),
  deleted: vi.fn(),
  download: vi.fn(),
  copy: vi.fn(),
  share: vi.fn(),
  shareFromSource: vi.fn(),
  available: vi.fn(),
  open: vi.fn(),
  uuid: vi.fn(),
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
    readonly uri: string;

    constructor(source: Directory | string, name?: string) {
      this.uri = typeof source === "string" ? source : `${source.uri}/${encodeURIComponent(name!)}`;
    }

    get name(): string {
      return decodeURIComponent(this.uri.split("/").at(-1)!);
    }

    create(): void {
      mocks.modified.set(this.uri, Date.now());
    }

    get modificationTime(): number | null {
      return mocks.modified.get(this.uri) ?? null;
    }

    get size(): number {
      return mocks.fileSize;
    }

    async copy(destination: File): Promise<void> {
      await mocks.copy(this.uri, destination.uri);
    }
  }

  return { Directory, File, Paths: { cache: "file:///cache" } };
});

vi.mock("expo", () => ({ requireNativeModule: () => ({ openFile: mocks.open }) }));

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
import { acquireCachedMediaDownload, downloadVersionedMedia } from "./mediaDownloadCache";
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
  mocks.modified.clear();
  mocks.fileSize = 64;
  mocks.deleted.mockReset();
  mocks.download.mockReset();
  mocks.copy.mockReset();
  mocks.share.mockReset();
  mocks.shareFromSource.mockReset();
  mocks.available.mockReset();
  mocks.uuid.mockReset();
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

describe("versioned media downloads", () => {
  const clip = {
    url: "https://host.test/first/clip.mp4",
    attachment: { name: "clip.mp4", mimeType: "video/mp4" },
  };

  it("shares a complete verified download across a token rotation, while cancellation only releases one reader", async () => {
    const gate = Promise.withResolvers<boolean>();
    const verifying = Promise.withResolvers<void>();
    const verify = vi.fn(() => {
      verifying.resolve();
      return gate.promise;
    });
    const first = new AbortController();
    const second = new AbortController();
    const key = "overlapping";
    const a = downloadVersionedMedia({ ...clip, key, verify, signal: first.signal });
    await verifying.promise;
    expect(acquireCachedMediaDownload(key)).toBeNull();
    const b = downloadVersionedMedia({ ...clip, key, verify, signal: second.signal });
    first.abort();
    expect(await a).toBeNull();
    gate.resolve(true);
    const saved = await b;
    expect(saved).not.toBeNull();
    saved!.dispose();
    const share = await downloadVersionedMedia({
      ...clip,
      url: "https://host.test/new/clip.mp4",
      key,
      verify,
      signal: second.signal,
    });
    expect(share?.uri).toBe(saved!.uri);
    await share!.share(second.signal);
    expect(mocks.share).toHaveBeenCalledOnce();
    share!.dispose();
    expect(mocks.download).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledOnce();
  });

  it("cleans up an unshared original from a previous app launch on the next download", async () => {
    const directory = `file:///cache/t3-attachment-downloads/render-${NOW}-00000000-0000-4000-8000-000000000123`;
    mocks.directories.add(directory);
    const file = await downloadAttachmentForPreview({
      ...clip,
      signal: new AbortController().signal,
    });
    expect(mocks.deleted).toHaveBeenCalledWith(directory);
    file?.dispose();
  });

  it("retains an old shared URI for the receiver after eviction and cleans it up after the latest share expires", async () => {
    const options = {
      ...clip,
      key: "late-share",
      signal: new AbortController().signal,
      verify: async () => true,
    };
    const original = await downloadVersionedMedia(options);
    const directory = original!.uri.slice(0, original!.uri.lastIndexOf("/original/"));
    const day = 24 * 60 * 60_000;
    vi.mocked(Date.now).mockReturnValue(NOW + 2 * day);
    await original!.share(options.signal);
    original!.dispose();
    mocks.fileSize = 0;
    expect(acquireCachedMediaDownload(options.key)).toBeNull();
    const triggerCleanup = () => downloadAttachmentForPreview({ ...clip, signal: options.signal });
    (await triggerCleanup())?.dispose();
    expect(mocks.directories.has(directory)).toBe(true);
    vi.mocked(Date.now).mockReturnValue(NOW + 3 * day + 1);
    (await triggerCleanup())?.dispose();
    expect(mocks.directories.has(directory)).toBe(false);
  });

  it("discards an original that changed during download, then retries the transfer", async () => {
    const options = { ...clip, key: "changing", signal: new AbortController().signal };
    await expect(downloadVersionedMedia({ ...options, verify: async () => false })).rejects.toThrow(
      "The file could not be loaded",
    );
    expect(acquireCachedMediaDownload(options.key)).toBeNull();
    expect(mocks.deleted).toHaveBeenCalledOnce();
    const file = await downloadVersionedMedia({ ...options, verify: async () => true });
    expect(mocks.download).toHaveBeenCalledTimes(2);
    file?.dispose();
  });

  it("rejects a purged local copy and leaves an oversized download alive until its last borrower finishes", async () => {
    const options = {
      ...clip,
      key: "purged",
      signal: new AbortController().signal,
      verify: async () => true,
    };
    const first = await downloadVersionedMedia(options);
    mocks.fileSize = 0;
    expect(acquireCachedMediaDownload(options.key)).toBeNull();
    expect(mocks.deleted).not.toHaveBeenCalled();
    first!.dispose();
    expect(mocks.deleted).toHaveBeenCalledOnce();
    mocks.fileSize = 300 * 1024 * 1024;
    const verify = vi.fn(async () => true);
    const file = await downloadVersionedMedia({ ...options, verify });
    expect(verify).not.toHaveBeenCalled();
    expect(acquireCachedMediaDownload(options.key)).toBeNull();
    expect(mocks.deleted).toHaveBeenCalledTimes(1);
    file!.dispose();
    expect(mocks.deleted).toHaveBeenCalledTimes(2);
  });
});
