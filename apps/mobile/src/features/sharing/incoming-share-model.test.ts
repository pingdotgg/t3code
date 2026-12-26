import { describe, expect, it, vi } from "vite-plus/test";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { ResolvedSharePayload, SharePayload } from "expo-sharing";

import {
  buildIncomingShareDraft,
  createIncomingShareFileCleanup,
  hasIncomingShareContent,
  isOwnedShareFileUri,
  isShareFileUriUnderOwnedRoots,
  selectIncomingShareAttachments,
  selectIncomingShareAttachmentsForServer,
} from "./incoming-share-model";

const nativeImage = vi.hoisted(() => ({
  resize: vi.fn(),
}));

vi.mock("expo-image-manipulator", () => ({
  SaveFormat: { PNG: "png", JPEG: "jpeg" },
  ImageManipulator: {
    manipulate: (source: string | { width: number; height: number }) => {
      let size = typeof source === "string" ? { width: 3000, height: 1500 } : source;
      const context = {
        release: vi.fn(),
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
    expect(removeOwnedFile).toHaveBeenCalledWith("file:///cache/resized.png");
  });

  it("attaches a shared image labelled image/jpg as an image/jpeg image", async () => {
    const persistedUri = "file:///documents/t3-composer-attachments/photo.jpg";

    const draft = await buildIncomingShareDraft({
      id: "share-jpg",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [
        { shareType: "image", value: "content://shared/photo.jpg", mimeType: "image/jpg" },
      ],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "YWJj",
        persistFile: async () => persistedUri,
        readSize: async () => 3,
        removeOwnedFile: async () => undefined,
      },
    });

    expect(draft.warnings).toEqual([]);
    expect(draft.attachments).toEqual([
      expect.objectContaining({ type: "image", mimeType: "image/jpeg", fileUri: persistedUri }),
    ]);
  });

  it("compresses oversized shared images without metadata when resizeImages is false", async () => {
    nativeImage.resize.mockClear();
    const oversizedBase64 = "A".repeat(Math.ceil((PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1) / 3) * 4);
    const persistedUri = "file:///documents/t3-composer-attachments/large.jpg";
    const persistFile = vi.fn(async () => persistedUri);

    const draft = await buildIncomingShareDraft({
      id: "share-oversized-no-resize",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [
        { shareType: "image", value: "content://shared/large.jpg", mimeType: "image/jpeg" },
      ],
      resolvedPayloads: [],
      resizeImages: false,
      fileReader: {
        readBase64: async () => oversizedBase64,
        persistFile,
        readSize: async () => 3,
        removeOwnedFile: async () => undefined,
      },
    });

    expect(nativeImage.resize).not.toHaveBeenCalled();
    expect(persistFile).toHaveBeenCalledWith("file:///cache/resized.png", "large.jpg");
    expect(draft.attachments).toHaveLength(1);
    expect(draft.warnings).toEqual([]);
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
});

describe("share cleanup ownership", () => {
  const ownedRoots = [
    "file:///var/mobile/Containers/Data/Application/APP/Documents/",
    "file:///var/mobile/Containers/Shared/AppGroup/GROUP",
  ];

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

  it.each(["android", "ios"] as const)(
    "cleans fitted image copies on %s commit and rollback without broadening incoming deletion",
    async (platform) => {
      const header = Buffer.alloc(24);
      header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      header.set([0x49, 0x48, 0x44, 0x52], 12);
      header.writeUInt32BE(3000, 16);
      header.writeUInt32BE(1500, 20);
      const cacheUri =
        platform === "android"
          ? "file:///data/user/0/codes.t3.app/cache/"
          : "file:///var/mobile/Containers/Data/Application/APP/Library/Caches/";
      const otherRootUris =
        platform === "android"
          ? ["file:///data/user/0/codes.t3.app/files/"]
          : [
              "file:///var/mobile/Containers/Data/Application/APP/Documents/",
              "file:///var/mobile/Containers/Shared/AppGroup/GROUP/",
            ];
      const ownedIncomingUri =
        platform === "android"
          ? `${cacheUri}expo-sharing/0b0e3f0c-6c1d-4b53-9d0a-2f6f1c3a9e11/a.png`
          : "file:///var/mobile/Containers/Shared/AppGroup/GROUP/a.png";
      const unownedIncomingUri =
        platform === "android"
          ? `${cacheUri}other/sender.png`
          : "file:///private/var/mobile/Containers/Shared/FileProvider/OTHER/sender.png";
      const persistedUri = `${otherRootUris[0]}t3-composer-attachments/a.png`;

      const run = async (action: "cleanup" | "rollback") => {
        const deleted: string[] = [];
        const fileCleanup = createIncomingShareFileCleanup(async (uri, appCreatedCopy) => {
          if (appCreatedCopy || isOwnedShareFileUri(uri, { platform, cacheUri, otherRootUris })) {
            deleted.push(uri);
          }
        });
        await buildIncomingShareDraft({
          id: `share-${platform}-${action}`,
          createdAt: "2026-07-15T10:00:00.000Z",
          payloads: [{ shareType: "image", value: unownedIncomingUri, mimeType: "image/png" }],
          resolvedPayloads: [
            {
              shareType: "image",
              value: unownedIncomingUri,
              mimeType: "image/png",
              contentUri: ownedIncomingUri,
              contentType: "image",
              contentMimeType: "image/png",
              contentSize: 24,
              originalName: "a.png",
            },
          ],
          fileReader: {
            readBase64: async () => header.toString("base64"),
            persistFile: async () => {
              fileCleanup.trackPersisted(persistedUri);
              return persistedUri;
            },
            readSize: async () => 3,
            removeOwnedFile: fileCleanup.trackOwned,
            removeGeneratedFile: fileCleanup.trackGenerated,
          },
        });
        await fileCleanup[action]();
        return deleted;
      };

      const onCommit = await run("cleanup");
      expect(onCommit).toContain("file:///cache/resized.png");
      expect(onCommit).toContain(ownedIncomingUri);
      expect(onCommit).not.toContain(unownedIncomingUri);
      expect(onCommit).not.toContain(persistedUri);

      const onRollback = await run("rollback");
      expect(onRollback).toContain("file:///cache/resized.png");
      expect(onRollback).toContain(persistedUri);
      expect(onRollback).not.toContain(ownedIncomingUri);
      expect(onRollback).not.toContain(unownedIncomingUri);
    },
  );
});
