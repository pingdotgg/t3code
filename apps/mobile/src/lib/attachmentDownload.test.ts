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
  createDownloadTask: vi.fn(),
  requestPhotos: vi.fn(async () => {}),
  appState: { currentState: "active", listeners: new Set<() => void>() },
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
    static createDownloadTask = mocks.createDownloadTask;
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

vi.mock("expo", () => ({ requireNativeModule: () => ({ openFile: mocks.open }) }));
vi.mock("expo-image-picker", () => ({
  requestMediaLibraryPermissionsAsync: mocks.requestPhotos,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    get currentState() {
      return mocks.appState.currentState;
    },
    addEventListener: (_: string, listener: () => void) => {
      mocks.appState.listeners.add(listener);
      return { remove: () => mocks.appState.listeners.delete(listener) };
    },
  },
}));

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

  describe("a video downloaded in a background session", () => {
    const video = {
      url: input.url,
      attachment: { name: "clip.mp4", mimeType: "video/mp4" },
      background: true,
    };
    const setAppState = (state: string) => {
      mocks.appState.currentState = state;
      for (const listener of mocks.appState.listeners) listener();
    };
    const pendingTask = () => {
      const cancel = vi.fn();
      mocks.createDownloadTask.mockImplementation(() => ({
        cancel,
        downloadAsync: () => new Promise((_, reject) => cancel.mockImplementation(reject)),
        acknowledgeBackgroundCompletionAsync: async () => {},
      }));
      return cancel;
    };

    beforeEach(() => {
      vi.useFakeTimers();
      mocks.appState.currentState = "active";
    });
    afterEach(() => {
      vi.useRealTimers();
      expect(mocks.appState.listeners.size).toBe(0);
    });

    it("cancels the transfer and reports a failure when nothing arrives while the app is open", async () => {
      const cancel = pendingTask();
      const result = downloadAttachmentForPreview({
        ...video,
        signal: new AbortController().signal,
      });
      const failure = expect(result).rejects.toThrow("Could not download the attachment.");

      await vi.advanceTimersByTimeAsync(59_000);
      mocks.createDownloadTask.mock.calls[0]![2].onProgress();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(cancel).toHaveBeenCalledOnce();
      await failure;
    });

    it("keeps the transfer while the app is away and gives it a fresh wait on return", async () => {
      const cancel = pendingTask();
      const result = downloadAttachmentForPreview({
        ...video,
        signal: new AbortController().signal,
      });
      const failure = expect(result).rejects.toThrow();

      await vi.advanceTimersByTimeAsync(10_000);
      setAppState("background");
      await vi.advanceTimersByTimeAsync(600_000);
      setAppState("active");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(cancel).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      await failure;
    });

    it("asks for Photos before the download and holds iOS awake until disposal", async () => {
      const acknowledge = vi.fn(async () => {});
      mocks.createDownloadTask.mockReturnValue({
        downloadAsync: async () => {},
        acknowledgeBackgroundCompletionAsync: acknowledge,
      });

      const preview = await downloadAttachmentForPreview({
        ...video,
        signal: new AbortController().signal,
      });

      expect(mocks.requestPhotos).toHaveBeenCalledBefore(mocks.createDownloadTask);
      expect(mocks.download).not.toHaveBeenCalled();
      expect(acknowledge).not.toHaveBeenCalled();
      preview?.dispose();
      expect(acknowledge).toHaveBeenCalledOnce();
    });
  });
});
