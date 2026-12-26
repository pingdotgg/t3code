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
  move: vi.fn(),
  app: { active: true, listeners: new Set<() => void>() },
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

    get parentDirectory(): Directory {
      return new Directory(this.uri.slice(0, this.uri.lastIndexOf("/")));
    }

    async copy(destination: File): Promise<void> {
      await mocks.copy(this.uri, destination.uri);
    }

    delete(): void {
      mocks.deleted(this.uri);
    }

    async move(destination: File): Promise<void> {
      await mocks.move(this.uri, destination.uri);
    }
  }

  return { Directory, File, Paths: { cache: "file:///cache" } };
});

vi.mock("expo", () => ({ requireNativeModule: () => ({ openFile: mocks.open }) }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

vi.mock("expo-sharing", () => ({
  isAvailableAsync: mocks.available,
  shareAsync: mocks.share,
}));

vi.mock("./appState", () => ({
  isAppActive: () => mocks.app.active,
  subscribeAppState: (onChange: () => void) => {
    mocks.app.listeners.add(onChange);
    return () => mocks.app.listeners.delete(onChange);
  },
}));
vi.mock("./uuid", () => ({ uuidv4: mocks.uuid }));
vi.mock("./shareFileFromSource", () => ({ shareFileFromSource: mocks.shareFromSource }));

import { Platform } from "react-native";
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
  mocks.createDownloadTask.mockReset();
  mocks.move.mockReset();
  mocks.app.active = true;
  mocks.app.listeners.clear();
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

describe("video saves on iOS", () => {
  it.each([
    ["saved", "stays open", ["normal done"], ["normal"]],
    ["failed", "stays open but goes offline", ["normal lost"], ["normal"]],
    ["saved", "stays away", ["leave", "normal lost", "background done"], ["normal", "background"]],
    [
      "saved",
      "returns before iOS reports what it cut off",
      ["leave", "return", "background lost", "normal lost", "normal done"],
      ["normal", "background", "normal"],
    ],
    [
      "saved",
      "returns after both were cut off",
      ["leave", "background lost", "normal lost", "return", "normal done"],
      ["normal", "background", "normal"],
    ],
    [
      "saved",
      "returns offline",
      ["leave", "normal lost", "return", "normal lost", "background done"],
      ["normal", "background", "normal"],
    ],
    [
      "failed",
      "returns to a dead server",
      ["leave", "background lost", "normal lost", "return", "normal lost"],
      ["normal", "background", "normal"],
    ],
    [
      "cancelled",
      "closes the chat while away",
      ["leave", "background lost", "normal lost", "close"],
      ["normal", "background"],
    ],
    [
      "cancelled",
      "closes the chat as the download finishes",
      ["leave", "normal lost", "close", "background done"],
      ["normal", "background"],
    ],
    [
      "saved",
      "finishes both downloads at once",
      ["leave", "normal done", "background done"],
      ["normal", "background"],
    ],
  ])("%s when the app %s", async (outcome, _app, steps, downloads) => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue("ios");
    const started: Array<PromiseWithResolvers<void> & { name: string; signal: AbortSignal }> = [];
    const acknowledge = vi.fn(async () => {});
    const start = (name: string, signal: AbortSignal) => {
      const download = { ...Promise.withResolvers<void>(), name, signal };
      started.push(download);
      return download.promise;
    };
    mocks.download.mockImplementation((_url, _file, options) => start("normal", options.signal));
    mocks.createDownloadTask.mockImplementation((_url, _file, options) => ({
      downloadAsync: () => start("background", options.signal),
      acknowledgeBackgroundCompletionAsync: acknowledge,
    }));
    const chat = new AbortController();
    let dispose = () => {};
    const result = downloadAttachmentForPreview({
      url: input.url,
      attachment: { name: "clip.mp4", mimeType: "video/mp4" },
      signal: chat.signal,
      background: true,
    }).then(
      (file) => {
        if (!file) return "cancelled";
        dispose = file.dispose;
        return "saved";
      },
      () => "failed",
    );
    await vi.waitFor(() => expect(started).toHaveLength(1));

    for (const step of steps) {
      const download = started.findLast(({ name }) => step.startsWith(name));
      if (download) {
        if (step.endsWith("done")) download.resolve();
        else download.reject(new Error("The network connection was lost."));
        await download.promise.catch(() => {});
      } else if (step === "close") {
        chat.abort();
      } else {
        mocks.app.active = step === "return";
        // iOS reports leaving twice: "inactive", then "background".
        for (const onChange of [...mocks.app.listeners, ...mocks.app.listeners]) onChange();
      }
    }

    expect(await result).toBe(outcome);
    expect(started.map(({ name }) => name)).toEqual(downloads);
    expect(started.every(({ signal }) => signal.aborted)).toBe(true);
    expect(mocks.app.listeners.size).toBe(0);

    // Acknowledging lets iOS suspend the app: only after the caller is done, but then every time.
    if (outcome === "saved") expect(acknowledge).not.toHaveBeenCalled();
    dispose();
    const finished = steps.filter((step) => step === "background done").length;
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledTimes(finished));
  });
});
