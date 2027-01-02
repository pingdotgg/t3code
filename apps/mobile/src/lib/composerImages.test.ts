import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ComposerAttachmentUploadState } from "./composerAttachmentUploadQueue";

const files = new Map<
  string,
  { base64: string; deleted: boolean; text?: string; mimeType?: string }
>();

const manipulator = vi.hoisted(() => {
  const state = { sourceSize: { width: 0, height: 0 }, renderedBase64: "cmVuZGVyZWQ=" };
  const manipulate = vi.fn((source: string | { width: number; height: number }) => {
    let size = typeof source === "string" ? state.sourceSize : source;
    const context = {
      release: vi.fn(),
      resize: vi.fn((next: { width: number; height: number }) => {
        size = next;
        return context;
      }),
      renderAsync: vi.fn(async () => ({
        ...size,
        release: vi.fn(),
        saveAsync: vi.fn(async (options: { format: string }) => {
          const uri = `file:///cache/rendered.${options.format}`;
          files.set(uri, { base64: state.renderedBase64, deleted: false });
          return { uri, base64: state.renderedBase64 };
        }),
      })),
    };
    return context;
  });
  return { state, manipulate };
});

vi.mock("expo-image-manipulator", () => ({
  ImageManipulator: { manipulate: manipulator.manipulate },
  SaveFormat: { JPEG: "jpeg", PNG: "png" },
}));

vi.mock("expo-file-system", () => ({
  File: class {
    readonly uri: string;
    readonly name: string;
    readonly parentDirectory: { readonly uri: string };

    constructor(parent: string | { readonly uri: string }, name?: string) {
      const parentUri = typeof parent === "string" ? parent : parent.uri;
      this.uri = name ? `${parentUri}/${name}` : parentUri;
      this.name = name ?? this.uri.split("/").at(-1) ?? "file";
      this.parentDirectory = { uri: this.uri.slice(0, -(this.name.length + 1)) };
    }

    get exists(): boolean {
      return files.has(this.uri) && files.get(this.uri)?.deleted === false;
    }

    get type(): string {
      return files.get(this.uri)?.mimeType ?? "";
    }

    get size(): number | null {
      const entry = files.get(this.uri);
      return entry && !entry.deleted
        ? Math.floor((entry.base64.replace(/=+$/, "").length * 3) / 4)
        : null;
    }

    async copy(destination: { readonly uri: string }): Promise<void> {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing file");
      files.set(destination.uri, { ...entry });
    }

    // Pasted images must not cross into JS as base64 text.
    async base64(): Promise<string> {
      throw new Error("base64 read");
    }

    async bytes(): Promise<Uint8Array> {
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) throw new Error("missing file");
      return Buffer.from(entry.base64, "base64");
    }

    open() {
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) throw new Error("missing file");
      let offset = 0;
      const bytes = Buffer.from(entry.base64, "base64");
      return {
        readBytes: async (length: number) => {
          const chunk = bytes.subarray(offset, offset + length);
          offset += chunk.byteLength;
          return chunk;
        },
        close: () => {},
      };
    }

    delete(): void {
      const entry = files.get(this.uri);
      if (entry) {
        entry.deleted = true;
      }
    }

    create(): void {
      files.set(this.uri, { base64: "", deleted: false });
    }

    write(text: string): void {
      files.set(this.uri, { base64: "", deleted: false, text });
    }

    moveSync(destination: { readonly uri: string }): void {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing staged file");
      files.set(destination.uri, entry);
      files.delete(this.uri);
    }
  },
  Directory: class {
    readonly uri: string;

    constructor(parent: string, name: string) {
      this.uri = `${parent}/${name}`;
    }

    create(): void {}
  },
  FileMode: { ReadOnly: "r", WriteOnly: "w" },
  Paths: { document: "file:///documents" },
}));

vi.mock("expo", () => ({
  requireNativeModule: () => ({
    copyContentWithinLimit: async (uri: string, target: string) => {
      const entry = files.get(uri);
      if (!entry) throw new Error("missing file");
      files.set(target, { ...entry });
      return true;
    },
  }),
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: async (_algorithm: string, data: Uint8Array) => Uint8Array.from(data).buffer,
}));

vi.mock("./uuid", () => ({
  uuidv4: () => "attachment-id",
}));

import { convertPastedImagesToAttachments } from "./composerImages";

const STORED = "file:///documents/t3-composer-attachments/attachment-id";

describe("native pasted image cleanup", () => {
  beforeEach(() => {
    files.clear();
    manipulator.state.renderedBase64 = "cmVuZGVyZWQ=";
  });

  it("preserves the reported image type of extensionless Android content URIs", async () => {
    const uri = "content://media/external/images/media/42";
    files.set(uri, { base64: "aGVsbG8=", deleted: false, mimeType: "image/jpeg" });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.jpeg",
        mimeType: "image/jpeg",
        fileUri: `${STORED}-pasted-image.jpeg`,
        previewUri: `${STORED}-pasted-image.jpeg`,
        contentDigest: "bytes:68656c6c6f",
      }),
    ]);
    expect(attachments[0]).not.toHaveProperty("dataUrl");
    expect(files.get(`${STORED}-pasted-image.jpeg`)?.base64).toBe("aGVsbG8=");
    expect(files.get(uri)?.deleted).toBe(false);
    expect(files.get(`${STORED}-pasted-image`)?.deleted).toBe(true);
  });

  it("renders unsupported images to JPEG and removes the cache file after attaching", async () => {
    const uri = "content://media/external/images/media/43";
    files.set(uri, { base64: "b3JpZ2luYWw=", deleted: false, mimeType: "image/heic" });
    manipulator.state.sourceSize = { width: 100, height: 100 };

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.jpeg",
        mimeType: "image/jpeg",
        fileUri: `${STORED}-pasted-image.jpeg`,
      }),
    ]);
    expect(files.get(`${STORED}-pasted-image.jpeg`)?.base64).toBe("cmVuZGVyZWQ=");
    expect(files.get("file:///cache/rendered.jpeg")?.deleted).toBe(true);
    expect(files.get(uri)?.deleted).toBe(false);
  });

  it("stores owned pastes in an attachment file and deletes the source", async () => {
    const uri =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/id.png";
    const gif =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/anim.gif";
    files.set(uri, { base64: "aGVsbG8=", deleted: false });
    files.set(gif, { base64: "R0lGODlh", deleted: false });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri, gif],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        fileUri: `${STORED}-pasted-image.png`,
        previewUri: `${STORED}-pasted-image.png`,
      }),
      expect.objectContaining({ mimeType: "image/gif", fileUri: `${STORED}-pasted-image.gif` }),
    ]);
    expect(files.get(`${STORED}-pasted-image.png`)?.base64).toBe("aGVsbG8=");
    expect(files.get(`${STORED}-pasted-image.gif`)?.base64).toBe("R0lGODlh");
    expect(files.get(uri)?.deleted).toBe(true);
    expect(files.get(gif)?.deleted).toBe(true);
  });

  it("preserves images over 2000px without resizing when resizeImages is false", async () => {
    const header = new Uint8Array(24);
    header.set([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    ]);
    new DataView(header.buffer).setUint32(16, 1080);
    new DataView(header.buffer).setUint32(20, 4000);
    const pngBase64 = Buffer.from(header).toString("base64");
    const uri = "content://media/external/images/media/44";
    files.set(uri, { base64: pngBase64, deleted: false, mimeType: "image/png" });
    manipulator.manipulate.mockClear();

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
      resizeImages: false,
    });

    expect(attachments).toHaveLength(1);
    expect(files.get(`${STORED}-pasted-image.png`)?.base64).toBe(pngBase64);
    expect(manipulator.manipulate).not.toHaveBeenCalled();
  });

  it("scales a local PNG over 2000px from its file header", async () => {
    const header = new Uint8Array(24);
    header.set([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
    ]);
    new DataView(header.buffer).setUint32(16, 1080);
    new DataView(header.buffer).setUint32(20, 4000);
    const uri = "file:///tmp/t3-composer-paste/tall.png";
    files.set(uri, { base64: Buffer.from(header).toString("base64"), deleted: false });
    manipulator.state.sourceSize = { width: 1080, height: 4000 };

    const { attachments } = await convertPastedImagesToAttachments({ uris: [uri] });

    expect(attachments).toEqual([
      expect.objectContaining({ mimeType: "image/png", contentDigest: "bytes:72656e6465726564" }),
    ]);
    expect(files.get(`${STORED}-pasted-image.png`)?.base64).toBe("cmVuZGVyZWQ=");
    expect(files.get("file:///cache/rendered.png")?.deleted).toBe(true);
  });

  it("converts HEIC without forcing a 2000px resize when resizeImages is false", async () => {
    const uri = "content://media/external/images/media/45";
    files.set(uri, { base64: "b3JpZ2luYWw=", deleted: false, mimeType: "image/heic" });
    manipulator.state.sourceSize = { width: 3024, height: 4032 };
    manipulator.manipulate.mockClear();

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
      resizeImages: false,
    });

    expect(attachments).toHaveLength(1);
    expect(manipulator.manipulate).toHaveBeenCalledTimes(1);
    expect(manipulator.manipulate).toHaveBeenCalledWith(uri, undefined);
    const context = manipulator.manipulate.mock.results[0]?.value as {
      resize: ReturnType<typeof vi.fn>;
    };
    expect(context.resize).not.toHaveBeenCalled();
  });
});

describe("composerStripAttachments", () => {
  const image = {
    id: "img-1",
    type: "image" as const,
    name: "shot.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 10,
    dataUrl: "",
  };
  const video = {
    id: "vid-1",
    type: "file" as const,
    name: "clip.mp4",
    mimeType: "video/mp4",
    sizeBytes: 20,
    fileUri: "file:///clip.mp4",
  };
  const doc = {
    id: "doc-1",
    type: "file" as const,
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    fileUri: "file:///notes.txt",
  };

  it("keeps media beside a document rather than dropping the whole strip", async () => {
    const { composerStripAttachments } = await import("./composerImages");
    expect(
      composerStripAttachments([doc, image, video] as never, () => ({
        status: "uploading",
        progress: 0.5,
      })).map((a) => a.id),
    ).toEqual(["img-1", "vid-1"]);
  });

  it("shows a document whose upload failed until its retry finishes", async () => {
    const { composerStripAttachments } = await import("./composerImages");
    const strip = (upload: ComposerAttachmentUploadState) =>
      composerStripAttachments([doc, image] as never, (a) =>
        a.id === "doc-1" ? upload : undefined,
      ).map((a) => a.id);
    expect(strip({ status: "failed", reason: "Service unavailable" })).toEqual(["doc-1", "img-1"]);
    expect(strip({ status: "uploading", progress: 0.4, retrying: true })).toEqual([
      "doc-1",
      "img-1",
    ]);
    expect(strip({ status: "ready" })).toEqual(["img-1"]);
  });
});
