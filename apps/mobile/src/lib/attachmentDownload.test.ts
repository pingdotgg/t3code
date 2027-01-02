import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  directories: new Set<string>(),
  deleted: vi.fn(),
  download: vi.fn(),
  copy: vi.fn(),
  bytes: vi.fn<() => Promise<Uint8Array>>(),
  write: vi.fn<(uri: string, bytes: Uint8Array) => Promise<void>>(),
  share: vi.fn(),
  shareFromSource: vi.fn(),
  available: vi.fn(),
  open: vi.fn(),
  uuid: vi.fn(),
  platform: { OS: "android" },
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

    bytes = mocks.bytes;

    write(bytes: Uint8Array): Promise<void> {
      return mocks.write(this.uri, bytes);
    }

    async copy(destination: File): Promise<void> {
      await mocks.copy(this.uri, destination.uri);
    }
  }

  return { Directory, File, Paths: { cache: "file:///cache" } };
});

vi.mock("expo", () => ({ requireNativeModule: () => ({ openFile: mocks.open }) }));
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
  shareVoiceRecording,
} from "./attachmentDownload";
import { isForegroundHandoffActive } from "./foreground-handoff";

const NOW = 1_787_990_400_000;
const input = {
  url: "https://chosen-environment.example/api/assets/signed-token/report.pdf",
  attachment: { name: "report.pdf", mimeType: "application/pdf" },
};

beforeEach(() => {
  mocks.platform.OS = "android";
  mocks.open.mockReset();
  mocks.open.mockResolvedValue(undefined);
  mocks.directories.clear();
  mocks.deleted.mockReset();
  mocks.download.mockReset();
  mocks.copy.mockReset();
  mocks.bytes.mockReset();
  mocks.write.mockReset();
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

  it("declares no type on iOS when it came from the name, which iOS would rename", async () => {
    mocks.platform.OS = "ios";
    const share = (mimeType: string) =>
      downloadAndShareAttachment({
        ...input,
        attachment: { name: "SCAN.PDF", mimeType },
        signal: new AbortController().signal,
      });
    await share("application/octet-stream");
    expect(mocks.share).toHaveBeenLastCalledWith(expect.any(String), { dialogTitle: "SCAN.PDF" });
    await share("application/pdf");
    expect(mocks.share).toHaveBeenLastCalledWith(expect.any(String), {
      mimeType: "application/pdf",
      dialogTitle: "SCAN.PDF",
    });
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

describe("rejected voice recordings", () => {
  it.each(["pcm", "m4a"])("reports an unavailable share sheet for %s exports", async (ext) => {
    mocks.available.mockResolvedValue(false);
    mocks.bytes.mockResolvedValue(new Uint8Array([0, 1]));
    await expect(
      shareVoiceRecording(`file:///cache/original.${ext}`, new AbortController().signal),
    ).rejects.toThrow();
    expect(mocks.share).not.toHaveBeenCalled();
    expect(mocks.deleted).not.toHaveBeenCalled();
  });

  it("keeps a separate M4A for receivers that open it after the chooser returns", async () => {
    const source = "file:///cache/original.m4a";
    await shareVoiceRecording(source, new AbortController().signal);
    const copy = mocks.copy.mock.calls[0]![1];
    expect(copy).toMatch(/\/recording-\d+\.m4a$/);
    expect(mocks.copy).toHaveBeenCalledWith(source, copy);
    expect(mocks.share).toHaveBeenCalledWith(
      copy,
      expect.objectContaining({ mimeType: "audio/mp4" }),
    );
    expect(mocks.deleted).not.toHaveBeenCalled();
  });

  it.each(["share", "cancel", "fail"])("shares only a complete WAV (%s)", async (action) => {
    const controller = new AbortController();
    const samples = new Uint8Array([0, 128, 255, 127]);
    mocks.bytes.mockResolvedValue(samples);
    mocks.write.mockImplementation(async () => {
      if (action === "cancel") controller.abort();
      if (action === "fail") throw new Error("Disk full");
    });
    const sharing = shareVoiceRecording("file:///cache/live.pcm", controller.signal);
    if (action === "fail") await expect(sharing).rejects.toThrow("Disk full");
    else await sharing;

    if (action !== "share") {
      expect(mocks.share).not.toHaveBeenCalled();
      expect(mocks.deleted).toHaveBeenCalledOnce();
      return;
    }
    const [uri, wav] = mocks.write.mock.calls[0]!;
    expect(uri).toMatch(/\/recording-\d+\.wav$/);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.slice(8, 12))).toBe("WAVE");
    expect(wav.slice(44)).toEqual(samples);
    expect(mocks.share).toHaveBeenCalledWith(
      uri,
      expect.objectContaining({ mimeType: "audio/wav" }),
    );
    expect(mocks.deleted).not.toHaveBeenCalled();
  });
});
