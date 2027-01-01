import * as NodeCrypto from "node:crypto";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ComposerAttachmentUploadState } from "./composerAttachmentUploadQueue";

const files = new Map<
  string,
  { base64: string; deleted: boolean; text?: string; mimeType?: string; sizeBytes?: number }
>();

const fileSystemMocks = vi.hoisted(() => ({
  base64: vi.fn(),
  open: vi.fn(),
  bytes: vi.fn(),
  size: vi.fn(),
}));

const manipulator = vi.hoisted(() => {
  const state = {
    sourceSize: { width: 0, height: 0 },
    renderedBase64: "cmVuZGVyZWQ=",
    renderedSizeBytesByFormat: {} as Partial<Record<string, number>>,
    saveOptions: [] as Array<{ format: string; base64?: boolean }>,
  };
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
        saveAsync: vi.fn(async (options: { format: string; base64?: boolean }) => {
          state.saveOptions.push(options);
          const uri = `file:///cache/rendered.${options.format}`;
          const sizeBytes = state.renderedSizeBytesByFormat[options.format];
          files.set(uri, {
            base64: state.renderedBase64,
            deleted: false,
            ...(sizeBytes === undefined ? {} : { sizeBytes }),
          });
          return options.base64 === false ? { uri } : { uri, base64: state.renderedBase64 };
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
      fileSystemMocks.size(this.uri);
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) return null;
      return entry.sizeBytes ?? Math.floor((entry.base64.replace(/=+$/, "").length * 3) / 4);
    }

    open(mode: string) {
      fileSystemMocks.open(this.uri, mode);
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) {
        throw new Error("missing file");
      }
      const raw = Uint8Array.from(Buffer.from(entry.base64, "base64"));
      let offset = 0;
      return {
        readBytes: async (length: number) => {
          const slice = raw.subarray(offset, offset + length);
          offset += slice.byteLength;
          return slice;
        },
        close: vi.fn(),
      };
    }

    async bytes(): Promise<Uint8Array> {
      fileSystemMocks.bytes(this.uri);
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) {
        throw new Error("missing file");
      }
      return Uint8Array.from(Buffer.from(entry.base64, "base64"));
    }

    async copy(destination: { readonly uri: string }): Promise<void> {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing file");
      files.set(destination.uri, { ...entry });
    }

    async base64(): Promise<string> {
      fileSystemMocks.base64(this.uri);
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) {
        throw new Error("missing file");
      }
      return entry.base64;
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
      const { sizeBytes: _providerSize, ...copied } = entry;
      files.set(target, copied);
      return true;
    },
  }),
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: async (_algorithm: string, data: Uint8Array) => {
    const hash = NodeCrypto.createHash("sha256").update(data).digest();
    return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength);
  },
}));

vi.mock("./uuid", () => ({
  uuidv4: () => "attachment-id",
}));

import { convertPastedImagesToAttachments } from "./composerImages";

const STORED = "file:///documents/t3-composer-attachments/attachment-id";

function makePngBytes(width: number, height: number, fillByte = 0): Uint8Array {
  const bytes = new Uint8Array(Math.max(24, fillByte === 0 ? 24 : 32));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  if (fillByte !== 0) bytes[24] = fillByte;
  return bytes;
}

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

describe("native pasted image cleanup", () => {
  beforeEach(() => {
    files.clear();
    fileSystemMocks.base64.mockClear();
    fileSystemMocks.open.mockClear();
    fileSystemMocks.bytes.mockClear();
    fileSystemMocks.size.mockClear();
    manipulator.manipulate.mockClear();
    manipulator.state.renderedBase64 = "cmVuZGVyZWQ=";
    manipulator.state.renderedSizeBytesByFormat = {};
    manipulator.state.saveOptions = [];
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
        contentDigest: `bytes:${sha256Hex(Buffer.from("aGVsbG8=", "base64"))}`,
      }),
    ]);
    expect(attachments[0]).not.toHaveProperty("dataUrl");
    expect(files.get(`${STORED}-pasted-image.jpeg`)?.base64).toBe("aGVsbG8=");
    expect(files.get(uri)?.deleted).toBe(false);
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
  it("resizes local PNGs over 2000px without reading base64 and hashes persisted bytes", async () => {
    const uri =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/large.png";
    const uriA =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/a.png";
    const uriB =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/b.png";
    const largeBytes = makePngBytes(1290, 2796);
    const bytesA = makePngBytes(800, 600, 1);
    const bytesB = makePngBytes(800, 600, 2);
    files.set(uri, { base64: Buffer.from(largeBytes).toString("base64"), deleted: false });
    manipulator.state.sourceSize = { width: 1290, height: 2796 };

    const resized = await convertPastedImagesToAttachments({ uris: [uri], existingCount: 0 });
    expect(resized.attachments).toHaveLength(1);
    expect(fileSystemMocks.base64).not.toHaveBeenCalled();
    expect(fileSystemMocks.open).toHaveBeenCalledWith(uri, "r");
    expect(manipulator.state.saveOptions).toEqual([
      expect.objectContaining({ format: "png", base64: false }),
    ]);
    expect(resized.attachments[0]?.contentDigest).toBe(
      `bytes:${sha256Hex(Buffer.from("cmVuZGVyZWQ=", "base64"))}`,
    );

    files.set(uriA, { base64: Buffer.from(bytesA).toString("base64"), deleted: false });
    files.set(uriB, { base64: Buffer.from(bytesA).toString("base64"), deleted: false });
    const same = await convertPastedImagesToAttachments({ uris: [uriA, uriB], existingCount: 0 });
    expect(same.attachments[0]?.contentDigest).toBe(same.attachments[1]?.contentDigest);
    expect(same.attachments[0]?.contentDigest).toBe(`bytes:${sha256Hex(bytesA)}`);

    files.set(uriA, { base64: Buffer.from(bytesB).toString("base64"), deleted: false });
    const different = await convertPastedImagesToAttachments({ uris: [uriA], existingCount: 0 });
    expect(different.attachments[0]?.contentDigest).not.toBe(same.attachments[0]?.contentDigest);
    expect(fileSystemMocks.base64).not.toHaveBeenCalled();
  });

  it("sniffs preview-attached local image MIME from bounded header bytes without base64", async () => {
    const uri = "file:///cache/preview-shot";
    const pngBytes = makePngBytes(640, 480);
    files.set(uri, { base64: Buffer.from(pngBytes).toString("base64"), deleted: false });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      previewNames: ["preview.png"],
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        name: "preview.png",
        mimeType: "image/png",
        contentDigest: `bytes:${sha256Hex(pngBytes)}`,
      }),
    ]);
    expect(fileSystemMocks.open).toHaveBeenCalledWith(uri, "r");
    expect(fileSystemMocks.base64).not.toHaveBeenCalled();
    expect(manipulator.manipulate).not.toHaveBeenCalled();
  });

  it("falls back to JPEG without base64 when a local PNG exceeds 10 MB", async () => {
    const uri =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/huge.png";
    const pngBytes = makePngBytes(1290, 2796);
    files.set(uri, {
      base64: Buffer.from(pngBytes).toString("base64"),
      deleted: false,
      sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1,
    });
    manipulator.state.sourceSize = { width: 1290, height: 2796 };
    manipulator.state.renderedBase64 = "LzlqLzJRPT0=";
    manipulator.state.renderedSizeBytesByFormat = {
      png: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1,
      jpeg: 1024,
    };

    const { attachments, error } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(error).toBeNull();
    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.jpeg",
        mimeType: "image/jpeg",
        sizeBytes: 1024,
      }),
    ]);
    expect(manipulator.state.saveOptions.map((option) => option.format)).toEqual([
      "png",
      "png",
      "png",
      "png",
      "jpeg",
    ]);
    expect(manipulator.state.saveOptions.every((option) => option.base64 === false)).toBe(true);
    expect(fileSystemMocks.base64).not.toHaveBeenCalled();
  });

  it("skips base64 and manipulation for local PNGs over 2000px when resizeImages is false", async () => {
    const uri =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/no-resize.png";
    const pngBytes = makePngBytes(1080, 4000);
    files.set(uri, { base64: Buffer.from(pngBytes).toString("base64"), deleted: false });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
      resizeImages: false,
    });

    expect(attachments).toHaveLength(1);
    expect(fileSystemMocks.base64).not.toHaveBeenCalled();
    expect(manipulator.manipulate).not.toHaveBeenCalled();
  });

  it("attaches Android content URIs reporting size 0 without reading synchronous size", async () => {
    const uri = "content://com.android.providers.media.documents/document/image%3A99";
    const pngBytes = makePngBytes(640, 480);
    files.set(uri, {
      base64: Buffer.from(pngBytes).toString("base64"),
      deleted: false,
      mimeType: "image/png",
      sizeBytes: 0,
    });

    const { attachments, error } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(error).toBeNull();
    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.png",
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
        contentDigest: `bytes:${sha256Hex(pngBytes)}`,
      }),
    ]);
    expect(fileSystemMocks.size).not.toHaveBeenCalledWith(uri);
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
