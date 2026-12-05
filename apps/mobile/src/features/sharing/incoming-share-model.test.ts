import { describe, expect, it, vi } from "vite-plus/test";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  UploadChatImageAttachment,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { ResolvedSharePayload, SharePayload } from "expo-sharing";

import {
  buildIncomingShareDraft,
  hasIncomingShareContent,
  isOwnedShareFileUri,
  isShareFileUriUnderOwnedRoots,
  selectIncomingShareAttachments,
  selectIncomingShareAttachmentsForServer,
} from "./incoming-share-model";

const decodeUploadChatImageAttachment = Schema.decodeUnknownSync(UploadChatImageAttachment);

const nativeImage = vi.hoisted(() => ({
  resize: vi.fn(),
}));

vi.mock("expo-image-manipulator", () => ({
  SaveFormat: { PNG: "png", JPEG: "jpeg" },
  ImageManipulator: {
    manipulate: (source: string | { width: number; height: number }) => {
      let size = typeof source === "string" ? { width: 3000, height: 1500 } : source;
      const context = {
        resize: (next: { width: number; height: number }) => {
          nativeImage.resize(next);
          size = next;
          return context;
        },
        renderAsync: async () => ({
          ...size,
          release: () => {},
          saveAsync: async () => ({ uri: "file:///cache/resized.png", base64: "YWJj" }),
        }),
      };
      return context;
    },
  },
}));

describe("incoming native shares", () => {
  it("converts shared text, URLs, and images into a durable composer draft", async () => {
    const image: SharePayload = {
      shareType: "image",
      value: "file:///shared/Screenshot.png",
      mimeType: "image/png",
    };
    const payloads: SharePayload[] = [
      { shareType: "text", value: "Please explain this error" },
      { shareType: "url", value: "https://example.com/issue/1" },
      { shareType: "text", value: "Please explain this error" },
      image,
    ];
    const resolvedImage: ResolvedSharePayload = {
      ...image,
      contentUri: image.value,
      contentType: "image",
      contentMimeType: "image/png",
      contentSize: 3,
      originalName: "Screenshot.png",
    };
    const removeOwnedFile = vi.fn(() => Promise.resolve());
    const readBase64 = vi.fn(async () => "YWJj");
    const persistedUri = "file:///documents/t3-composer-attachments/Screenshot.png";
    const persistFile = vi.fn(async () => persistedUri);

    const result = await buildIncomingShareDraft({
      id: "share-1",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads,
      resolvedPayloads: [resolvedImage],
      fileReader: {
        readBase64,
        persistFile,
        readSize: async (uri) => (uri === persistedUri ? 3 : null),
        removeOwnedFile,
      },
    });

    expect(result).toEqual({
      schemaVersion: 1,
      id: "share-1",
      createdAt: "2026-07-15T10:00:00.000Z",
      text: "Please explain this error\n\nhttps://example.com/issue/1",
      attachments: [
        {
          id: "share-1-image-3",
          type: "image",
          name: "Screenshot.png",
          mimeType: "image/png",
          sizeBytes: 3,
          fileUri: persistedUri,
          previewUri: persistedUri,
        },
      ],
      warnings: [],
    });
    expect(removeOwnedFile).toHaveBeenCalledWith(image.value);
    expect(removeOwnedFile).not.toHaveBeenCalledWith(persistedUri);
    expect(hasIncomingShareContent(result)).toBe(true);
  });

  it("persists the resized PNG for a shared image over 2000px", async () => {
    const header = Buffer.alloc(24);
    header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    header.set([0x49, 0x48, 0x44, 0x52], 12);
    header.writeUInt32BE(3000, 16);
    header.writeUInt32BE(1500, 20);
    const persistedUri = "file:///documents/t3-composer-attachments/screenshot.png";
    const persistFile = vi.fn(async () => persistedUri);
    const removeOwnedFile = vi.fn(async (_uri: string) => undefined);

    const draft = await buildIncomingShareDraft({
      id: "share-resize",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [
        { shareType: "image", value: "content://shared/screenshot", mimeType: "image/png" },
      ],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => header.toString("base64"),
        persistFile,
        readSize: async () => 3,
        removeOwnedFile,
      },
    });

    expect(nativeImage.resize).toHaveBeenCalledWith({ width: 2000, height: 1000 });
    expect(persistFile).toHaveBeenCalledWith("file:///cache/resized.png", "screenshot");
    expect(draft.attachments).toEqual([
      {
        id: "share-resize-image-0",
        type: "image",
        name: "screenshot",
        mimeType: "image/png",
        sizeBytes: 3,
        fileUri: persistedUri,
        previewUri: persistedUri,
      },
    ]);
    expect(draft.warnings).toEqual([]);
    expect(removeOwnedFile).not.toHaveBeenCalledWith(persistedUri);
  });

  it("releases a shared image when its stored size cannot be measured", async () => {
    const image: SharePayload = {
      shareType: "image",
      value: "file:///shared/photo.png",
      mimeType: "image/png",
    };
    const persistedUri = "file:///documents/t3-composer-attachments/photo.png";
    const removeOwnedFile = vi.fn(async (_uri: string) => undefined);
    const result = await buildIncomingShareDraft({
      id: "share-unmeasured",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [image],
      resolvedPayloads: [
        {
          ...image,
          contentUri: image.value,
          contentType: "image",
          contentMimeType: "image/png",
          contentSize: 3,
          originalName: "photo.png",
        },
      ],
      fileReader: {
        readBase64: async () => "unused",
        persistFile: async () => persistedUri,
        readSize: async () => null,
        removeOwnedFile,
      },
    });

    expect(result.attachments).toEqual([]);
    expect(result.warnings).toEqual(["'photo.png' is empty or could not be read."]);
    expect(removeOwnedFile).toHaveBeenCalledWith(persistedUri);
    expect(removeOwnedFile).toHaveBeenCalledWith(image.value);
  });

  it("skips oversized images and releases the temporary native file", async () => {
    const image: SharePayload = {
      shareType: "image",
      value: "file:///shared/huge.png",
      mimeType: "image/png",
    };
    const readBase64 = vi.fn(async () => "unused");
    const removeOwnedFile = vi.fn(() => Promise.resolve());

    const result = await buildIncomingShareDraft({
      id: "share-2",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [image],
      resolvedPayloads: [
        {
          ...image,
          contentUri: image.value,
          contentType: "image",
          contentMimeType: "image/png",
          contentSize: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1,
          originalName: "huge.png",
        },
      ],
      fileReader: { readBase64, removeOwnedFile },
    });

    expect(result.attachments).toEqual([]);
    expect(result.warnings).toEqual(["'huge.png' exceeds the 10 MB attachment limit."]);
    expect(readBase64).not.toHaveBeenCalled();
    expect(removeOwnedFile).toHaveBeenCalledWith(image.value);
    expect(hasIncomingShareContent(result)).toBe(false);
  });

  it("reports an empty shared image without calling it oversized", async () => {
    const removeOwnedFile = vi.fn(async (_uri: string) => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-empty-img",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [{ shareType: "image", value: "file:///shared/empty.png", mimeType: "image/png" }],
      resolvedPayloads: [],
      fileReader: { readBase64: async () => "", removeOwnedFile },
    });

    expect(result.attachments).toEqual([]);
    expect(result.warnings).toEqual(["'empty.png' is empty or could not be read."]);
    expect(removeOwnedFile).toHaveBeenCalledWith("file:///shared/empty.png");
  });

  it("keeps a shared PDF on disk without converting its contents to base64", async () => {
    const file: SharePayload = {
      shareType: "file",
      value: "file:///shared/report.pdf",
      mimeType: "application/pdf",
    };
    const readBase64 = vi.fn(async () => "unused");
    const persistFile = vi.fn(async () => "file:///documents/report.pdf");
    const removeOwnedFile = vi.fn(async (_uri: string) => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-report",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [file],
      resolvedPayloads: [
        {
          ...file,
          contentUri: file.value,
          contentType: "file",
          contentMimeType: "application/pdf",
          contentSize: 42,
          originalName: "report.pdf",
        },
      ],
      fileReader: { readBase64, persistFile, removeOwnedFile },
    });

    expect(result.attachments).toEqual([
      {
        id: "share-report-file-0",
        type: "file",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: "file:///documents/report.pdf",
      },
    ]);
    expect(readBase64).not.toHaveBeenCalled();
    expect(persistFile).toHaveBeenCalledWith(file.value, "report.pdf");
    expect(removeOwnedFile).toHaveBeenCalledWith(file.value);
  });

  it.each([
    { value: "file:///shared/clip.MOV", mimeType: "video/quicktime", originalName: "clip.MOV" },
    { value: "content://media/videos/12", mimeType: "video/mp4", originalName: "clip.mp4" },
  ])("imports a shared video from $value without reading it as an image", async (video) => {
    const sizeBytes = 20 * 1024 * 1024;
    const fileUri = `file:///documents/${video.originalName}`;
    const readBase64 = vi.fn(async () => "unused");
    const persistFile = vi.fn(async () => fileUri);
    const removeOwnedFile = vi.fn(async () => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-video",
      createdAt: "2026-08-30T10:00:00.000Z",
      payloads: [{ ...video, shareType: "video" }],
      resolvedPayloads: [],
      fileReader: { readBase64, persistFile, readSize: async () => sizeBytes, removeOwnedFile },
    });

    expect(result.warnings).toEqual([]);
    expect(result.attachments).toEqual([
      {
        id: "share-video-file-0",
        type: "file",
        name: video.originalName,
        mimeType: video.mimeType,
        sizeBytes,
        fileUri,
      },
    ]);
    expect(readBase64).not.toHaveBeenCalled();
    expect(removeOwnedFile).toHaveBeenCalledWith(video.value);
    expect(
      selectIncomingShareAttachments({
        attachments: result.attachments,
        maxFileAttachmentBytes: 50 * 1024 * 1024,
      }),
    ).toEqual({ attachments: result.attachments, warnings: [] });
    expect(
      selectIncomingShareAttachments({
        attachments: result.attachments,
        maxFileAttachmentBytes: 10 * 1024 * 1024,
      }),
    ).toEqual({
      attachments: [],
      warnings: [`'${video.originalName}' exceeds the 10 MB attachment limit.`],
    });
  });

  it("reports an unreadable shared file without calling it oversized", async () => {
    const file: SharePayload = {
      shareType: "file",
      value: "file:///shared/empty.txt",
      mimeType: "text/plain",
    };

    const result = await buildIncomingShareDraft({
      id: "share-empty",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [file],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "unused",
        readSize: async () => 0,
        removeOwnedFile: async () => undefined,
      },
    });

    expect(result.attachments).toEqual([]);
    expect(result.warnings).toEqual(["'empty.txt' is empty or could not be read."]);
  });

  it("treats an empty MIME type and file name from the share source as missing", async () => {
    const file: SharePayload = {
      shareType: "file",
      value: "content://com.example.provider/attachments/report.docx",
      mimeType: "",
      originalName: "",
    };

    const result = await buildIncomingShareDraft({
      id: "share-blank",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [file],
      resolvedPayloads: [
        {
          ...file,
          contentUri: file.value,
          contentType: "file",
          contentMimeType: "",
          contentSize: 42,
          originalName: "",
        },
      ],
      fileReader: {
        readBase64: async () => "unused",
        removeOwnedFile: async () => undefined,
      },
    });

    expect(result.warnings).toEqual([]);
    expect(result.attachments).toEqual([
      {
        id: "share-blank-file-0",
        type: "file",
        name: "report.docx",
        mimeType: "application/octet-stream",
        sizeBytes: 42,
        fileUri: file.value,
      },
    ]);
  });

  it("reads an Android content URI's size after copying it into app-owned storage", async () => {
    const file: SharePayload = {
      shareType: "file",
      value: "content://shared/report",
      mimeType: "application/pdf",
    };
    const persistFile = vi.fn(async () => "file:///documents/report.pdf");
    const readSize = vi.fn(async (uri: string) => (uri.startsWith("content:") ? null : 42));

    const result = await buildIncomingShareDraft({
      id: "share-android-report",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [file],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "unused",
        persistFile,
        readSize,
        removeOwnedFile: async () => undefined,
      },
    });

    expect(result.attachments).toEqual([
      {
        id: "share-android-report-file-0",
        type: "file",
        name: "report",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: "file:///documents/report.pdf",
      },
    ]);
    expect(readSize.mock.calls).toEqual([
      ["content://shared/report"],
      ["file:///documents/report.pdf"],
    ]);
  });

  it("rejects a shared file whose persisted copy measures empty and releases the copy", async () => {
    const file: SharePayload = {
      shareType: "file",
      value: "content://shared/report",
      mimeType: "application/pdf",
    };
    const persistedUri = "file:///documents/report.pdf";
    const removeOwnedFile = vi.fn(async (_uri: string) => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-empty-copy",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [file],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "unused",
        persistFile: async () => persistedUri,
        readSize: async (uri) => (uri.startsWith("content:") ? 42 : 0),
        removeOwnedFile,
      },
    });

    expect(result.attachments).toEqual([]);
    expect(result.warnings).toEqual(["'report' is empty or could not be read."]);
    expect(removeOwnedFile.mock.calls.map(([uri]) => uri)).toContain(persistedUri);
  });

  it("keeps a no-copy file source that the returned attachment still owns", async () => {
    const sourceUri = "file:///documents/report.pdf";
    const removeOwnedFile = vi.fn(async () => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-no-copy",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [{ shareType: "file", value: sourceUri, mimeType: "application/pdf" }],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "unused",
        readSize: async () => 42,
        removeOwnedFile,
      },
    });

    expect(result.attachments[0]).toMatchObject({ type: "file", fileUri: sourceUri });
    expect(removeOwnedFile).not.toHaveBeenCalled();
  });

  it("keeps a persisted copy and releases distinct temporary source URIs", async () => {
    const payloadUri = "content://shared/report";
    const resolvedUri = "file:///cache/report.pdf";
    const persistedUri = "file:///documents/report.pdf";
    const removeOwnedFile = vi.fn(async (_uri: string) => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-copy",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [{ shareType: "file", value: payloadUri, mimeType: "application/pdf" }],
      resolvedPayloads: [
        {
          shareType: "file",
          value: payloadUri,
          mimeType: "application/pdf",
          contentUri: resolvedUri,
          contentType: "file",
          contentMimeType: "application/pdf",
          contentSize: 42,
          originalName: "report.pdf",
        },
      ],
      fileReader: {
        readBase64: async () => "unused",
        readSize: async () => 42,
        persistFile: async () => persistedUri,
        removeOwnedFile,
      },
    });

    expect(result.attachments[0]).toMatchObject({ type: "file", fileUri: persistedUri });
    expect(removeOwnedFile.mock.calls.map(([uri]) => uri)).toEqual([resolvedUri, payloadUri]);
  });

  it("names an image from its raw Android display name when a mixed share skips resolution", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const persistFile = vi.fn(async (_uri: string, name: string) => `file:///documents/${name}`);

    const result = await buildIncomingShareDraft({
      id: "share-mixed",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [
        {
          shareType: "image",
          value: "content://com.android.providers.media.documents/document/image%3A42",
          mimeType: "image/png",
          originalName: "vacation.png",
        },
        {
          shareType: "file",
          value: "content://com.android.providers.media.documents/document/document%3A99",
          mimeType: "application/pdf",
          originalName: "notes.pdf",
        },
      ],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => pngBase64,
        persistFile,
        readSize: async () => 68,
        removeOwnedFile: () => {},
      },
    });

    expect(result.attachments.map((attachment) => attachment.name)).toEqual([
      "vacation.png",
      "notes.pdf",
    ]);
    expect(persistFile.mock.calls.map(([, name]) => name)).toEqual(["vacation.png", "notes.pdf"]);
  });

  it("gives a resolved Android image with blank names a sendable filename", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
    const payload: SharePayload = {
      value: "content://example/photo/1",
      shareType: "image",
      mimeType: "image/png",
      originalName: null,
    };
    const result = await buildIncomingShareDraft({
      id: "share-blank-name",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [payload],
      resolvedPayloads: [
        {
          ...payload,
          originalName: " ",
          contentUri: "file:///cache/%20",
          contentType: "image",
          contentMimeType: "image/png",
          contentSize: 70,
        },
      ],
      fileReader: {
        readBase64: async () => pngBase64,
        persistFile: async (_uri, name) => `file:///documents/${encodeURIComponent(name)}`,
        readSize: async () => 70,
        removeOwnedFile: () => {},
      },
    });

    expect(result.warnings).toEqual([]);
    expect(result.attachments).toHaveLength(1);
    const upload = decodeUploadChatImageAttachment({
      ...result.attachments[0],
      dataUrl: `data:image/png;base64,${pngBase64}`,
    });
    expect(upload.name).toBe("shared-image-1.png");
  });

  it("uses current server support and limits when selecting a reserved share", () => {
    const file = {
      id: "file-1",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 6 * 1024 * 1024,
      fileUri: "file:///documents/report.pdf",
    };

    expect(
      selectIncomingShareAttachmentsForServer({ attachments: [file], serverConfig: null }),
    ).toEqual({ status: "pending" });
    expect(
      selectIncomingShareAttachmentsForServer({
        attachments: [file],
        serverConfig: { environment: { capabilities: {} } },
      }),
    ).toMatchObject({ status: "ready", attachments: [] });
    expect(
      selectIncomingShareAttachmentsForServer({
        attachments: [file],
        serverConfig: {
          environment: {
            capabilities: {
              fileAttachments: { maxUploadBytes: 5 * 1024 * 1024 },
            },
          },
        },
      }),
    ).toMatchObject({ status: "ready", attachments: [] });
    expect(
      selectIncomingShareAttachmentsForServer({
        attachments: [file],
        serverConfig: {
          environment: {
            capabilities: {
              fileAttachments: { maxUploadBytes: 10 * 1024 * 1024 },
            },
          },
        },
      }),
    ).toMatchObject({ status: "ready", attachments: [file] });
  });

  it("releases every temporary file when a share exceeds the attachment limit", async () => {
    const payloads = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 }, (_, index) => ({
      shareType: "image" as const,
      value: `file:///shared/${index}.png`,
      mimeType: "image/png",
    }));
    const removeOwnedFile = vi.fn(() => Promise.resolve());
    const readBase64 = vi.fn(async () => "YWJj");

    const result = await buildIncomingShareDraft({
      id: "share-3",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads,
      resolvedPayloads: [],
      fileReader: { readBase64, removeOwnedFile },
    });

    expect(result.attachments).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(result.warnings).toEqual([
      `Only the first ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} shared images were attached.`,
    ]);
    expect(readBase64).toHaveBeenCalledTimes(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(removeOwnedFile).toHaveBeenCalledTimes(payloads.length);
  });

  it("maps duplicate image payloads to distinct resolved files", async () => {
    const duplicate: SharePayload = {
      shareType: "image",
      value: "content://shared/screenshot",
      mimeType: "image/png",
    };
    const resolvedPayloads: ResolvedSharePayload[] = [
      {
        ...duplicate,
        contentUri: "file:///cache/first.png",
        contentType: "image",
        contentMimeType: "image/png",
        contentSize: 3,
        originalName: "first.png",
      },
      {
        ...duplicate,
        contentUri: "file:///cache/second.png",
        contentType: "image",
        contentMimeType: "image/png",
        contentSize: 3,
        originalName: "second.png",
      },
    ];
    const readBase64 = vi.fn(async (uri: string) =>
      uri.includes("first") ? "Zmlyc3Q=" : "c2Vjb25k",
    );
    const removeOwnedFile = vi.fn(async () => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-duplicates",
      createdAt: "2026-07-16T08:00:00.000Z",
      payloads: [duplicate, duplicate],
      resolvedPayloads,
      fileReader: { readBase64, removeOwnedFile },
    });

    expect(readBase64.mock.calls.map(([uri]) => uri)).toEqual([
      "file:///cache/first.png",
      "file:///cache/second.png",
    ]);
    expect(result.attachments.map((attachment) => attachment.name)).toEqual([
      "first.png",
      "second.png",
    ]);
    expect(removeOwnedFile).toHaveBeenCalledWith("file:///cache/first.png");
    expect(removeOwnedFile).toHaveBeenCalledWith("file:///cache/second.png");
  });

  it("keeps imported content when temporary-file cleanup fails", async () => {
    const image: SharePayload = {
      shareType: "image",
      value: "file:///shared/screenshot.png",
      mimeType: "image/png",
    };

    const result = await buildIncomingShareDraft({
      id: "share-cleanup-failure",
      createdAt: "2026-07-16T08:00:00.000Z",
      payloads: [image],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "YWJj",
        removeOwnedFile: async () => {
          throw new Error("file is busy");
        },
      },
    });

    expect(result.attachments).toHaveLength(1);
    expect(result.warnings).toEqual([]);
  });

  it("releases a persisted copy when a later step fails to read it", async () => {
    const file: SharePayload = {
      shareType: "file",
      value: "content://shared/report",
      mimeType: "application/pdf",
    };
    const persistedUri = "file:///documents/t3-composer-attachments/report.pdf";
    const removeOwnedFile = vi.fn(async (_uri: string) => undefined);

    const result = await buildIncomingShareDraft({
      id: "share-persist-leak",
      createdAt: "2026-07-16T08:00:00.000Z",
      payloads: [file],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "unused",
        persistFile: async () => persistedUri,
        readSize: async (uri) => {
          if (uri === persistedUri) {
            throw new Error("read failed");
          }
          return null;
        },
        removeOwnedFile,
      },
    });

    expect(result.attachments).toEqual([]);
    expect(result.warnings).toEqual(["read failed"]);
    expect(removeOwnedFile.mock.calls.map(([uri]) => uri)).toContain(persistedUri);
  });
});

describe("share cleanup ownership", () => {
  const ownedRoots = [
    "file:///var/mobile/Containers/Data/Application/APP/Documents/",
    "file:///var/mobile/Containers/Shared/AppGroup/GROUP",
  ];

  it("treats /private/var and /var as the same iOS location", () => {
    expect(
      isShareFileUriUnderOwnedRoots(
        "file:///private/var/mobile/Containers/Shared/AppGroup/GROUP/shared.pdf",
        ownedRoots,
      ),
    ).toBe(true);
    expect(
      isShareFileUriUnderOwnedRoots(
        "file:///var/mobile/Containers/Data/Application/APP/Documents/t3-composer-attachments/a.pdf",
        ["file:///private/var/mobile/Containers/Data/Application/APP/Documents/"],
      ),
    ).toBe(true);
  });

  it("refuses to delete a sender-owned open-in-place document", () => {
    expect(
      isShareFileUriUnderOwnedRoots(
        "file:///private/var/mobile/Containers/Shared/FileProvider/OTHER/File%20Provider%20Storage/taxes.pdf",
        ownedRoots,
      ),
    ).toBe(false);
  });

  it("refuses traversal segments that escape an owned root", () => {
    expect(
      isShareFileUriUnderOwnedRoots(
        "file:///var/mobile/Containers/Shared/AppGroup/GROUP/..%2F..%2FsenderDoc.pdf",
        ownedRoots,
      ),
    ).toBe(false);
    expect(
      isShareFileUriUnderOwnedRoots(
        "file:///var/mobile/Containers/Shared/AppGroup/GROUP/../senderDoc.pdf",
        ownedRoots,
      ),
    ).toBe(false);
    expect(
      isShareFileUriUnderOwnedRoots(
        "file:///var/mobile/Containers/Shared/AppGroup/GROUP/%2e%2e/senderDoc.pdf",
        ownedRoots,
      ),
    ).toBe(false);
  });

  it("deletes only the resolver's share copies on Android", () => {
    const data = "file:///data/user/0/codes.t3.app";
    const owned = (uri: string, platform = "android") =>
      isOwnedShareFileUri(uri, {
        platform,
        cacheUri: `${data}/cache/`,
        otherRootUris: [`${data}/files/`],
      });
    const copy = `${data}/cache/expo-sharing/0b0e3f0c-6c1d-4b53-9d0a-2f6f1c3a9e11`;
    expect(owned(`file:${copy.slice("file://".length)}/report.pdf`)).toBe(true);
    expect(
      owned(
        "file:///data/data/codes.t3.app/cache/expo-sharing/0b0e3f0c-6c1d-4b53-9d0a-2f6f1c3a9e11/a.png",
      ),
    ).toBe(true);
    for (const uri of [
      `${data}/files/t3-composer-attachments/id-report.pdf`,
      `${data}/files/SQLite/state.db`,
      `${data}/cache/http-cache/journal`,
      `${data}/cache/expo-sharing/notes/notes.txt`,
      `${copy}/..%2F..%2Ffiles%2FSQLite%2Fstate.db`,
      copy,
    ]) {
      expect(owned(uri)).toBe(false);
    }
    expect(owned(`${data}/files/SQLite/state.db`, "ios")).toBe(true);
  });

  it("refuses non-file URIs and the owned root itself", () => {
    expect(isShareFileUriUnderOwnedRoots("content://shared/report", ownedRoots)).toBe(false);
    expect(
      isShareFileUriUnderOwnedRoots(
        "file:///var/mobile/Containers/Shared/AppGroup/GROUP",
        ownedRoots,
      ),
    ).toBe(false);
  });
});
