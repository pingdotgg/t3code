import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { ImagePickerAsset } from "expo-image-picker";

// Bytes of image files the tests create, so stored attachments can be read back and measured.
const imageFiles = new Map<string, string>();

const mocks = vi.hoisted(() => ({
  documentUri: "file:///documents",
  cacheUri: "file:///caches",
  pickFile: vi.fn(),
  pickMedia: vi.fn(),
  copy: vi.fn(),
  copyContentWithinLimit: vi.fn(),
  delete: vi.fn(),
  open: vi.fn(),
  size: vi.fn(),
  readBase64: vi.fn(),
  manipulate: vi.fn(),
  release: vi.fn(),
}));

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;

    constructor(root: string | { readonly uri: string }, name: string) {
      this.uri = `${typeof root === "string" ? root : root.uri}/${name}`;
    }

    create(): void {}
  }

  class File {
    readonly uri: string;

    constructor(source: string | Directory, name?: string) {
      this.uri = source instanceof Directory ? `${source.uri}/${name}` : source;
    }

    get exists(): boolean {
      return true;
    }

    get size(): number | null {
      return mocks.size(this.uri) ?? null;
    }

    get name(): string {
      return this.uri.split("/").at(-1) ?? "";
    }

    get type(): string {
      return "video/quicktime";
    }

    create(): void {}

    open(mode: string) {
      return mocks.open(this.uri, mode);
    }

    async copy(destination: File): Promise<void> {
      mocks.copy(this.uri, destination.uri);
      const bytes = imageFiles.get(this.uri);
      if (bytes !== undefined) imageFiles.set(destination.uri, bytes);
    }

    async base64(): Promise<string> {
      return mocks.readBase64(this.uri);
    }

    delete(): void {
      mocks.delete(this.uri);
    }
  }

  return {
    Directory,
    File,
    FileMode: { ReadOnly: "r", WriteOnly: "w" },
    Paths: {
      get document() {
        return { uri: mocks.documentUri };
      },
      get cache() {
        return { uri: mocks.cacheUri };
      },
    },
  };
});

vi.mock("expo", () => ({
  requireNativeModule: () => ({ copyContentWithinLimit: mocks.copyContentWithinLimit }),
}));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: mocks.pickMedia }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: mocks.pickFile }));
vi.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg", PNG: "png", WEBP: "webp" },
  ImageManipulator: { manipulate: mocks.manipulate },
}));
vi.mock("./uuid", () => ({ uuidv4: () => "attachment-id" }));

import {
  convertPastedFilesToAttachments,
  isComposerImageAttachment,
  isPastedFileUri,
  pickComposerFiles,
  pickComposerImages,
  pickComposerMedia,
  removePersistedComposerAttachmentFile,
} from "./composerImages";
import { isForegroundHandoffActive } from "./foreground-handoff";

const STORED = "file:///documents/t3-composer-attachments/attachment-id";
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+XQAAAAASUVORK5CYII=";

function sizeOtherFilesAs(bytes: number): void {
  mocks.size.mockImplementation((uri: string) => {
    if (uri.startsWith("content:")) return null;
    const stored = imageFiles.get(uri);
    return stored === undefined ? bytes : Buffer.from(stored, "base64").byteLength;
  });
}

describe("composer file attachments", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mocks.documentUri = "file:///documents";
    mocks.cacheUri = "file:///caches";
    mocks.pickFile.mockReset();
    mocks.pickMedia.mockReset();
    mocks.copy.mockReset();
    mocks.copyContentWithinLimit.mockReset();
    mocks.delete.mockReset();
    mocks.open.mockReset();
    mocks.size.mockReset();
    mocks.readBase64.mockReset();
    mocks.manipulate.mockReset();
    mocks.open.mockImplementation((uri: string) => {
      const encoded = imageFiles.get(uri);
      if (encoded === undefined) return undefined;
      const bytes = Uint8Array.from(Buffer.from(encoded, "base64"));
      let offset = 0;
      return {
        readBytes: async (length: number) => {
          const slice = bytes.subarray(offset, offset + length);
          offset += slice.byteLength;
          return slice;
        },
        close: vi.fn(),
      };
    });
    imageFiles.clear();
    sizeOtherFilesAs(42);
  });

  describe("photo library image conversion", () => {
    const rendered = { uri: "file:///cache/ImageManipulator/photo.jpg", base64: "/9j/2Q==" };
    const photo: ImagePickerAsset = {
      uri: "file:///picker/photo.heic",
      type: "image",
      fileName: "photo.HEIC",
      mimeType: "image/heic",
      fileSize: 4 * 1024 * 1024,
      width: 4032,
      height: 3024,
    };
    type Size = { width: number; height: number };
    const native = {
      size: { width: 1, height: 1 } as Size,
      resizes: [] as Size[],
      saved: rendered as { uri: string; base64?: string },
      encode: null as ((size: Size, format: string) => { uri: string; base64?: string }) | null,
    };

    beforeEach(() => {
      native.size = { width: 1, height: 1 };
      native.resizes = [];
      native.saved = rendered;
      native.encode = null;
      mocks.manipulate.mockReset();
      mocks.release.mockReset();
      mocks.manipulate.mockImplementation((source: string | Size) => {
        let size = typeof source === "string" ? native.size : source;
        const context = {
          release: vi.fn(),
          resize(next: Size) {
            native.resizes.push(next);
            size = next;
            return context;
          },
          renderAsync: async () => ({
            width: size.width,
            height: size.height,
            release: mocks.release,
            saveAsync: async (options: { format: string; base64?: boolean }) => {
              const saved = native.encode?.(size, options.format) ?? native.saved;
              if (saved.base64 !== undefined) imageFiles.set(saved.uri, saved.base64);
              return options.base64 === false ? { uri: saved.uri } : saved;
            },
          }),
        };
        return context;
      });
    });

    it.each(["image/heic"])(
      "renders a %s photo to JPEG natively and stores it in an owned file",
      async (mimeType) => {
        mocks.pickMedia.mockResolvedValue({
          canceled: false,
          assets: [{ ...photo, mimeType }],
        });

        const result = await pickComposerImages({ existingCount: 0 });

        expect(mocks.pickMedia).toHaveBeenCalledWith(expect.objectContaining({ base64: false }));
        expect(mocks.manipulate).toHaveBeenCalledWith(photo.uri, {
          maxWidth: 2000,
          maxHeight: 2000,
        });
        expect(mocks.readBase64).not.toHaveBeenCalled();
        expect(result).toEqual({
          images: [
            {
              id: "attachment-id",
              type: "image",
              name: "photo.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 4,
              fileUri: `${STORED}-photo.jpg`,
              previewUri: `${STORED}-photo.jpg`,
            },
          ],
          error: null,
        });
      },
    );

    it.each([{ extension: "png", mimeType: "image/png", base64: ONE_PIXEL_PNG }])(
      "keeps original $extension bytes from the picker file",
      async (original) => {
        const name = `photo.${original.extension}`;
        mocks.pickMedia.mockResolvedValue({
          canceled: false,
          assets: [{ ...photo, fileName: name, mimeType: original.mimeType }],
        });
        mocks.readBase64.mockResolvedValue(original.base64);
        imageFiles.set(photo.uri, original.base64);

        const result = await pickComposerImages({ existingCount: 0 });

        expect(mocks.manipulate).not.toHaveBeenCalled();
        expect(mocks.open).toHaveBeenCalledWith(photo.uri, "r");
        expect(mocks.readBase64).not.toHaveBeenCalled();
        expect(result.error).toBeNull();
        expect(result.images).toEqual([
          expect.objectContaining({
            name,
            mimeType: original.mimeType,
            fileUri: `${STORED}-${name}`,
            sizeBytes: Buffer.from(original.base64, "base64").byteLength,
          }),
        ]);
        expect(result.images[0]).not.toHaveProperty("dataUrl");
        expect(imageFiles.get(`${STORED}-${name}`)).toBe(original.base64);
      },
    );

    it("deletes a 0-byte ImageManipulator render before failing", async () => {
      const emptyRender =
        "file:///caches/ImageManipulator/11111111-1111-4111-8111-111111111111.jpg";
      native.saved = { uri: emptyRender };
      mocks.size.mockImplementation((uri: string) => (uri === emptyRender ? 0 : 42));
      mocks.pickMedia.mockResolvedValue({
        canceled: false,
        assets: [photo],
      });

      const result = await pickComposerImages({ existingCount: 0 });

      expect(result).toEqual({
        images: [],
        error: "Failed to read 'photo.HEIC'.",
      });
      expect(mocks.delete).toHaveBeenCalledWith(emptyRender);
    });

    it("cleans up verified ImagePicker cache files after staging and refusal without touching external or durable files", async () => {
      const stagedPhoto = "file:///caches/ImagePicker/11111111-1111-4111-8111-111111111111.png";
      const stagedLiveVideo = "file:///caches/ImagePicker/11111111-1111-4111-8111-111111111111.mov";
      const externalPhoto = "file:///picker/keep.png";
      imageFiles.set(stagedPhoto, ONE_PIXEL_PNG);
      imageFiles.set(externalPhoto, ONE_PIXEL_PNG);
      mocks.pickMedia.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            ...photo,
            uri: stagedPhoto,
            fileName: "live.png",
            mimeType: "image/png",
            pairedVideoAsset: {
              uri: stagedLiveVideo,
              type: "video",
              fileName: "live.mov",
              mimeType: "video/quicktime",
              width: 1920,
              height: 1080,
            },
          },
          {
            ...photo,
            uri: externalPhoto,
            fileName: "keep.png",
            mimeType: "image/png",
          },
        ],
      });

      const staged = await pickComposerMedia({ existingCount: 0 });
      expect(staged.error).toBeNull();
      expect(staged.attachments).toHaveLength(2);
      expect(mocks.copy).toHaveBeenCalledBefore(mocks.delete);
      expect(mocks.delete.mock.calls).toEqual([[stagedPhoto], [stagedLiveVideo]]);
      expect(mocks.delete).not.toHaveBeenCalledWith(externalPhoto);
      expect(mocks.delete).not.toHaveBeenCalledWith(`${STORED}-live.png`);

      mocks.delete.mockClear();
      mocks.cacheUri = "file:///var/mobile/Caches";
      const refusedPhoto =
        "file:///private/var/mobile/Caches/ImagePicker/22222222-2222-4222-8222-222222222222.heic";
      const contentPhoto = "content://media/external/images/media/99";
      mocks.pickMedia.mockResolvedValueOnce({
        canceled: false,
        assets: [
          { ...photo, uri: refusedPhoto },
          { ...photo, uri: contentPhoto, fileName: "user.jpg", mimeType: "image/jpeg" },
        ],
      });

      const refused = await pickComposerMedia({
        existingCount: 0,
        acceptSelection: () => false,
      });
      expect(refused).toEqual({ attachments: [], error: null });
      expect(mocks.delete.mock.calls).toEqual([[refusedPhoto]]);
    });
  });

  describe("composer videos", () => {
    const image: ImagePickerAsset = {
      uri: "file:///picker/photo.png",
      type: "image",
      fileName: "photo.png",
      mimeType: "image/png",
      fileSize: 3,
      width: 1,
      height: 1,
    };

    beforeEach(() => {
      mocks.readBase64.mockResolvedValue(ONE_PIXEL_PNG);
    });
    const video: ImagePickerAsset = {
      uri: "file:///picker/clip.mov",
      type: "video",
      fileName: "clip.mov",
      mimeType: "video/quicktime",
      fileSize: 20 * 1024 * 1024,
      base64: null,
      width: 1920,
      height: 1080,
    };

    it("passes the upload limit to the camera and keeps the clip before removing the capture", async () => {
      mocks.pickMedia.mockResolvedValue({ canceled: false, assets: [video] });
      mocks.size.mockReturnValue(video.fileSize);

      const result = await pickComposerMedia({
        existingCount: 0,
        source: { captureMedia: mocks.pickMedia },
        maxVideoBytes: 25 * 1024 * 1024,
      });

      expect(mocks.pickMedia).toHaveBeenCalledWith(25 * 1024 * 1024);
      expect(result.attachments).toMatchObject([
        { type: "file", fileUri: `${STORED}-clip.mov`, sizeBytes: video.fileSize },
      ]);
      expect(mocks.copy).toHaveBeenCalledBefore(mocks.delete);
      expect(mocks.delete).toHaveBeenCalledWith(video.uri);
    });

    it("retains mixed photos and videos, keeping video bytes in durable file storage", async () => {
      mocks.pickMedia.mockResolvedValue({ canceled: false, assets: [image, video] });
      mocks.size.mockImplementation((uri: string) =>
        uri.endsWith("clip.mov") ? video.fileSize : 3,
      );

      const result = await pickComposerMedia({ existingCount: 0, maxVideoBytes: 50 * 1024 * 1024 });

      expect(mocks.pickMedia).toHaveBeenCalledWith(
        expect.objectContaining({
          mediaTypes: ["images", "videos"],
          shouldDownloadFromNetwork: true,
        }),
      );
      expect(result).toEqual({
        attachments: [
          expect.objectContaining({ type: "image", fileUri: `${STORED}-photo.png` }),
          {
            id: "attachment-id",
            type: "file",
            name: "clip.mov",
            mimeType: "video/quicktime",
            sizeBytes: video.fileSize,
            fileUri: "file:///documents/t3-composer-attachments/attachment-id-clip.mov",
          },
        ],
        error: null,
      });
      expect(mocks.copy).toHaveBeenCalledWith(
        video.uri,
        "file:///documents/t3-composer-attachments/attachment-id-clip.mov",
      );
      expect(mocks.delete).not.toHaveBeenCalled();
    });

    it.each([
      {
        reason: "actual size exceeds the server limit",
        reported: 42,
        stored: 2 * 1024 * 1024,
        limit: 1024 * 1024,
        error: "'clip.mov' exceeds the 1 MB attachment limit.",
      },
    ])(
      "rejects a video when $reason while retaining the selected photo",
      async ({ reported, stored, limit, error }) => {
        mocks.pickMedia.mockResolvedValue({
          canceled: false,
          assets: [{ ...video, fileSize: reported }, image],
        });
        mocks.size.mockImplementation((uri: string) => (uri.endsWith("clip.mov") ? stored : 3));

        const result = await pickComposerMedia({ existingCount: 0, maxVideoBytes: limit });

        expect(result).toEqual({
          attachments: [expect.objectContaining({ type: "image" })],
          error,
        });
        if (stored === 0) {
          expect(mocks.delete).toHaveBeenCalledWith(
            "file:///documents/t3-composer-attachments/attachment-id-clip.mov",
          );
        }
      },
    );
  });

  describe("images chosen through the file picker", () => {
    it.each([
      { name: "photo.bin", mimeType: "image/jpeg", expected: "image/jpeg" },
      { name: "photo.PNG", mimeType: "application/octet-stream", expected: "image/png" },
    ])("prepares $name ($mimeType) as $expected", async ({ name, mimeType, expected }) => {
      mocks.pickFile.mockResolvedValue({
        canceled: false,
        assets: [{ uri: `file:///picker/${name}`, name, mimeType, size: 3 }],
      });
      sizeOtherFilesAs(3);
      mocks.readBase64.mockResolvedValue(ONE_PIXEL_PNG);

      const result = await pickComposerFiles({ existingCount: 0 });

      expect(result).toEqual({
        files: [
          {
            id: "attachment-id",
            type: "image",
            name,
            mimeType: expected,
            sizeBytes: 3,
            fileUri: `${STORED}-${name}`,
            previewUri: `${STORED}-${name}`,
          },
        ],
        error: null,
      });
      expect(mocks.manipulate).not.toHaveBeenCalled();
      expect(mocks.delete).not.toHaveBeenCalled();
    });

    it("rejects a file named like an image whose bytes do not decode", async () => {
      mocks.pickFile.mockResolvedValue({
        canceled: false,
        assets: [{ uri: "file:///picker/shot.png", name: "shot.png", mimeType: "image/png" }],
      });
      sizeOtherFilesAs(33);
      mocks.readBase64.mockResolvedValue(
        Buffer.from("<!doctype html><title>404</title>").toString("base64"),
      );
      mocks.manipulate.mockReturnValue({
        release: vi.fn(),
        renderAsync: async () => {
          throw new Error("Could not decode image");
        },
      });

      const result = await pickComposerFiles({ existingCount: 0 });

      expect(result).toEqual({ files: [], error: "'shot.png' is empty or could not be read." });
      expect(mocks.delete).toHaveBeenCalledWith(`${STORED}-shot.png`);
    });

    it.each([{ name: "diagram.svg", mimeType: "image/svg+xml" }])(
      "keeps $name ($mimeType) as a file",
      async ({ name, mimeType }) => {
        mocks.pickFile.mockResolvedValue({
          canceled: false,
          assets: [{ uri: `file:///picker/${name}`, name, mimeType, size: 42 }],
        });

        const result = await pickComposerFiles({ existingCount: 0 });

        expect(result.error).toBeNull();
        expect(result.files).toEqual([expect.objectContaining({ type: "file", name, mimeType })]);
        expect(mocks.readBase64).not.toHaveBeenCalled();
        expect(mocks.manipulate).not.toHaveBeenCalled();
        expect(mocks.delete).not.toHaveBeenCalled();
      },
    );

    it.each([PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1])(
      "classifies a measured %s byte PNG independently of picker metadata and file limit",
      async (size) => {
        mocks.pickFile.mockResolvedValue({
          canceled: false,
          assets: [
            { uri: "file:///picker/photo.png", name: "photo.png", mimeType: "image/png", size: 1 },
          ],
        });
        mocks.size.mockReturnValue(size);
        mocks.readBase64.mockResolvedValue("YWJj");

        const result = await pickComposerFiles({
          existingCount: 0,
          maxBytes: size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES ? size : 1024,
        });

        expect(result.error).toBeNull();
        expect(result.files[0]?.type).toBe(
          size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES ? "file" : "image",
        );
        expect(isComposerImageAttachment(result.files[0]!)).toBe(
          size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        );
        expect(mocks.readBase64).not.toHaveBeenCalled();
      },
    );

    it("cleans up verified DocumentPicker cache copies after import, rejection, or closed questions without touching external files", async () => {
      const stagedPdf = "file:///caches/DocumentPicker/11111111-1111-4111-8111-111111111111.pdf";
      const stagedExtensionless =
        "file:///private/var/mobile/Caches/DocumentPicker/22222222-2222-4222-8222-222222222222.";
      const externalFile = "file:///downloads/keep.pdf";
      mocks.cacheUri = "file:///var/mobile/Caches";
      mocks.pickFile.mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: stagedExtensionless, name: "Makefile", mimeType: "text/plain", size: 12 },
          { uri: externalFile, name: "keep.pdf", mimeType: "application/pdf", size: 12 },
        ],
      });

      const accepted = await pickComposerFiles({ existingCount: 0 });
      expect(accepted.error).toBeNull();
      expect(accepted.files).toHaveLength(2);
      expect(mocks.delete.mock.calls).toEqual([[stagedExtensionless]]);

      mocks.delete.mockClear();
      mocks.cacheUri = "file:///caches";
      mocks.pickFile.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri: stagedPdf, name: "late.pdf", mimeType: "application/pdf", size: 12 }],
      });

      const rejected = await pickComposerFiles({
        existingCount: 0,
        acceptSelection: () => false,
      });
      expect(rejected).toEqual({ files: [], error: null });
      expect(mocks.delete.mock.calls).toEqual([[stagedPdf]]);
    });

    it("fits a large PNG when the resized image is within the limit", async () => {
      const header = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
      header.write("IHDR", 12);
      header.writeUInt32BE(4000, 16);
      header.writeUInt32BE(3000, 20);
      const original = header.toString("base64");
      mocks.readBase64.mockResolvedValue(original);
      imageFiles.set("file:///picker/photo.png", original);
      const resize = vi.fn();
      const renderAsync = vi.fn(async () => ({
        width: 4000,
        height: 3000,
        release: vi.fn(),
        saveAsync: vi.fn(async () => {
          const base64 = "YWJj";
          imageFiles.set("file:///cache/fitted.png", base64);
          return { uri: "file:///cache/fitted.png", base64 };
        }),
      }));
      mocks.manipulate.mockImplementation(() => {
        const context = {
          release: vi.fn(),
          resize: (size: unknown) => {
            resize(size);
            return context;
          },
          renderAsync,
        };
        return context;
      });
      mocks.pickFile.mockResolvedValue({
        canceled: false,
        assets: [{ uri: "file:///picker/photo.png", name: "photo.png", mimeType: "image/png" }],
      });

      const result = await pickComposerFiles({ existingCount: 0 });

      expect(resize).toHaveBeenCalledWith({ width: 2000, height: 1500 });
      expect(result).toEqual({
        files: [
          expect.objectContaining({
            type: "image",
            mimeType: "image/png",
            sizeBytes: 3,
            fileUri: `${STORED}-photo.png`,
          }),
        ],
        error: null,
      });
      expect(imageFiles.get(`${STORED}-photo.png`)).toBe("YWJj");
    });

    it("cleans up ImageManipulator cache files after resizing picked images whether persisted, oversized, or failing", async () => {
      const header = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
      header.write("IHDR", 12);
      header.writeUInt32BE(4000, 16);
      header.writeUInt32BE(3000, 20);
      const original = header.toString("base64");
      const fittedUri = "file:///caches/ImageManipulator/33333333-3333-4333-8333-333333333333.png";
      let fittedSize = 3;

      mocks.readBase64.mockResolvedValue(original);
      imageFiles.set("file:///picker/photo.png", original);
      mocks.size.mockImplementation((uri: string) => {
        if (uri === fittedUri) return fittedSize;
        const stored = imageFiles.get(uri);
        return stored === undefined ? 42 : Buffer.from(stored, "base64").byteLength;
      });
      mocks.manipulate.mockImplementation(() => {
        const context = {
          release: vi.fn(),
          resize: () => context,
          renderAsync: vi.fn(async () => ({
            width: 2000,
            height: 1500,
            release: vi.fn(),
            saveAsync: vi.fn(async () => {
              imageFiles.set(fittedUri, "YWJj");
              return { uri: fittedUri };
            }),
          })),
        };
        return context;
      });
      mocks.pickFile.mockResolvedValue({
        canceled: false,
        assets: [{ uri: "file:///picker/photo.png", name: "photo.png", mimeType: "image/png" }],
      });

      const persisted = await pickComposerFiles({ existingCount: 0 });
      expect(persisted.error).toBeNull();
      expect(persisted.files).toHaveLength(1);
      expect(mocks.delete).toHaveBeenCalledWith(fittedUri);

      mocks.delete.mockClear();
      fittedSize = PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1;
      const oversized = await pickComposerFiles({ existingCount: 0 });
      expect(oversized.error).toBeNull();
      expect(oversized.files).toHaveLength(1);
      expect(mocks.delete).toHaveBeenCalledWith(fittedUri);

      mocks.delete.mockClear();
      fittedSize = 3;
      mocks.copy.mockImplementation((source: string) => {
        if (source === fittedUri) throw new Error("disk full");
      });
      const failed = await pickComposerFiles({ existingCount: 0 });
      expect(failed.files).toEqual([]);
      expect(failed.error).toBe("disk full");
      expect(mocks.delete).toHaveBeenCalledWith(fittedUri);
    });
  });

  it("copies picked files into app-owned storage without loading their contents", async () => {
    mocks.pickFile.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///downloads/report.pdf",
          name: "report.pdf",
          mimeType: "application/pdf",
          size: 42,
        },
      ],
    });

    await expect(pickComposerFiles({ existingCount: 0 })).resolves.toEqual({
      files: [
        {
          id: "attachment-id",
          type: "file",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 42,
          fileUri: "file:///documents/t3-composer-attachments/attachment-id-report.pdf",
        },
      ],
      error: null,
    });
    expect(mocks.copy).toHaveBeenCalledWith(
      "file:///downloads/report.pdf",
      "file:///documents/t3-composer-attachments/attachment-id-report.pdf",
    );
  });

  it("preserves Android picker metadata instead of using the content URI document id", async () => {
    const uri = "content://com.android.providers.media.documents/document/video%3A18";
    mocks.pickFile.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri,
          name: "preview-h264.mp4",
          mimeType: "video/mp4",
          size: 620_992,
          lastModified: 0,
        },
      ],
    });
    mocks.size.mockReturnValue(620_992);
    mocks.copyContentWithinLimit.mockResolvedValue(true);

    await expect(pickComposerFiles({ existingCount: 0 })).resolves.toEqual({
      files: [
        {
          id: "attachment-id",
          type: "file",
          name: "preview-h264.mp4",
          mimeType: "video/mp4",
          sizeBytes: 620_992,
          fileUri: "file:///documents/t3-composer-attachments/attachment-id-preview-h264.mp4",
        },
      ],
      error: null,
    });
    expect(mocks.copyContentWithinLimit).toHaveBeenCalledWith(
      uri,
      "file:///documents/t3-composer-attachments/attachment-id-preview-h264.mp4",
      50 * 1024 * 1024,
    );
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it("ends the foreground handoff when the picker is canceled without copying files", async () => {
    mocks.pickFile.mockImplementation(async () => {
      expect(isForegroundHandoffActive()).toBe(true);
      return { canceled: true, assets: null };
    });

    await expect(pickComposerFiles({ existingCount: 0 })).resolves.toEqual({
      files: [],
      error: null,
    });

    expect(isForegroundHandoffActive()).toBe(false);
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("rejects files that exceed the environment's advertised upload limit", async () => {
    mocks.pickFile.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///downloads/archive.zip",
          name: "archive.zip",
          mimeType: "application/zip",
          size: 2 * 1024 * 1024,
        },
      ],
    });

    await expect(pickComposerFiles({ existingCount: 0, maxBytes: 1024 * 1024 })).resolves.toEqual({
      files: [],
      error: "'archive.zip' exceeds the 1 MB attachment limit.",
    });
    expect(mocks.copy).not.toHaveBeenCalled();
  });

  it("copies an Android file whose provider reports no size and only streams", async () => {
    mocks.size.mockImplementation((uri: string) => (uri.startsWith("content:") ? 0 : 42));
    mocks.copyContentWithinLimit.mockResolvedValue(true);
    mocks.pickFile.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "content://shared/report",
          name: "report.pdf",
          mimeType: "application/pdf",
          size: 0,
        },
      ],
    });

    await expect(pickComposerFiles({ existingCount: 0 })).resolves.toEqual({
      files: [
        {
          id: "attachment-id",
          type: "file",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 42,
          fileUri: "file:///documents/t3-composer-attachments/attachment-id-report.pdf",
        },
      ],
      error: null,
    });
  });

  it("stops at the limit when an Android pick of unknown size is too large to store", async () => {
    vi.stubEnv("EXPO_OS", "android");
    mocks.pickFile.mockImplementation(async (options: { copyToCacheDirectory: boolean }) => {
      if (options.copyToCacheDirectory) throw new Error("No space left on device");
      return {
        canceled: false,
        assets: [{ uri: "content://shared/archive", name: "archive.zip", size: null }],
      };
    });
    mocks.copyContentWithinLimit.mockResolvedValue(false);

    await expect(pickComposerFiles({ existingCount: 0 })).resolves.toEqual({
      files: [],
      error: "'archive.zip' exceeds the 50 MB attachment limit.",
    });
    expect(mocks.copy).not.toHaveBeenCalled();
  });

  it("deletes app-owned attachments without touching user-owned files", async () => {
    await removePersistedComposerAttachmentFile(
      "file:///documents/t3-composer-attachments/report.pdf",
    );
    await removePersistedComposerAttachmentFile("file:///downloads/report.pdf");

    expect(mocks.delete).toHaveBeenCalledOnce();
    expect(mocks.delete).toHaveBeenCalledWith(
      "file:///documents/t3-composer-attachments/report.pdf",
    );
  });

  it("removes a restored attachment from the current iOS document container", async () => {
    const fileName = "33333333-3333-4333-8333-333333333333-report%20%23.pdf";
    const oldUri = `file:///private/var/mobile/Containers/Data/Application/11111111-1111-4111-8111-111111111111/Documents/t3-composer-attachments/${fileName}`;
    mocks.documentUri =
      "file:///var/mobile/Containers/Data/Application/22222222-2222-4222-8222-222222222222/Documents";

    await removePersistedComposerAttachmentFile(oldUri);
    await removePersistedComposerAttachmentFile(
      `file:///var/mobile/Containers/Shared/FileProvider/other/Documents/t3-composer-attachments/${fileName}`,
    );
    await removePersistedComposerAttachmentFile(
      `${mocks.documentUri}/t3-composer-attachments/..%2F..%2Fsender.pdf`,
    );

    expect(mocks.delete.mock.calls).toEqual([
      [`${mocks.documentUri}/t3-composer-attachments/${fileName}`],
    ]);
  });
});

describe("pasted files", () => {
  it("attaches a file staged by the iOS composer under its original name", async () => {
    sizeOtherFilesAs(5);
    const directory = "file:///tmp/t3-composer-paste";
    const id = "0F4C2A52-9A31-4F0E-8C55-1B2D3E4F5A6B";
    const uri = `${directory}/${id}-Q3%20report%20100%25.pdf`;
    expect([uri, `${directory}/${id}.png`].map(isPastedFileUri)).toEqual([true, false]);

    const result = await convertPastedFilesToAttachments({ uris: [uri], maxBytes: 10 });

    expect(result).toMatchObject({
      attachments: [{ type: "file", name: "Q3 report 100%.pdf", sizeBytes: 5 }],
      error: null,
    });
    expect(mocks.delete).toHaveBeenCalledWith(uri);
  });
});
