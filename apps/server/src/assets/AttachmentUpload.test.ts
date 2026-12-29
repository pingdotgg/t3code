import * as AssetSigner from "./AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";
import { extractedTextPath } from "../attachmentPaths.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  claimPendingAttachments,
  releaseClaimedAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  deletePendingAttachment,
  FreeDiskBytes,
  issueAttachmentUploadUrl,
  storeAttachmentUpload,
  storeInlineAttachment,
  validateAttachmentUploadToken,
} from "./AttachmentUpload.ts";

const layerTest = AssetSigner.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-upload-" })),
  Layer.provideMerge(
    DocumentText.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 6,
} as const;

describe("AttachmentUpload", () => {
  it.effect.each([false, true])(
    "persists and replays immutable uploads (hard links unsupported: %s)",
    (unsupported) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = (claims: Parameters<typeof storeAttachmentUpload>[0], bytes: Uint8Array) =>
          storeAttachmentUpload(claims, bytes).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              unsupported
                ? {
                    ...fileSystem,
                    link: () =>
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "link",
                        }),
                      ),
                  }
                : fileSystem,
            ),
          );
        const bytes = docxFixture(docxParagraph("Violet crates: 19"));
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name: "cargo.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: bytes.length,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) throw new Error("Expected upload claims");
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        const filePath = path.join(config.attachmentsDir, `${issued.attachmentId}.docx`);
        const sidecar = extractedTextPath(filePath);
        expect(yield* fileSystem.readFileString(sidecar)).toContain("Violet crates: 19");
        const replacement = docxFixture(docxParagraph("Violet crates: 28"));
        expect(yield* store(claims, replacement)).toMatchObject({
          ok: false,
          status: 409,
        });
        expect(yield* fileSystem.readFile(filePath)).toEqual(Buffer.from(bytes));
        expect(yield* fileSystem.readFileString(sidecar)).toContain("Violet crates: 19");
        const claimed = yield* claimPendingAttachments({
          threadId: "document-thread",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(issued.attachmentId),
              name: claims.name,
              mimeType: claims.mimeType,
              sizeBytes: bytes.length,
            },
          ],
        });
        expect(claimed.claimedPaths).toHaveLength(2);
        expect(yield* fileSystem.readFileString(claimed.claimedPaths[1]!)).toContain(
          "Violet crates: 19",
        );
        yield* deletePendingAttachment(issued.attachmentId);
        expect(yield* fileSystem.exists(filePath)).toBe(false);
        expect(yield* fileSystem.exists(sidecar)).toBe(false);
        expect(yield* fileSystem.exists(claimed.claimedPaths[1]!)).toBe(true);
        yield* releaseClaimedAttachments(claimed.claimedPaths);
        expect(yield* fileSystem.exists(claimed.claimedPaths[1]!)).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );
  it.effect("rejects tampered and malformed upload tokens", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const [payload, signature] = token.split(".");

      expect(yield* validateAttachmentUploadToken(`${payload}x.${signature}`)).toBeNull();
      expect(yield* validateAttachmentUploadToken(`${token}.extra`)).toBeNull();
      expect(yield* validateAttachmentUploadToken("garbage")).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores the expected bytes without leaving temporary files", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, new Uint8Array([1, 2, 3]))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(6))).toEqual({ ok: true });
      expect(
        yield* fileSystem.exists(path.join(config.attachmentsDir, `${issued.attachmentId}.png`)),
      ).toBe(true);
      expect(
        (yield* fileSystem.readDirectory(config.attachmentsDir)).filter((entry) =>
          entry.endsWith(".part"),
        ),
      ).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("streams generic files to a path with their original extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "report.PDF",
        mimeType: "application/pdf",
        sizeBytes: 6,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(
        yield* storeAttachmentUpload(
          claims,
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
        ),
      ).toEqual({ ok: true });
      expect(issued.attachmentId).toMatch(/-pdf$/);
      expect(
        yield* fileSystem.readFile(path.join(config.attachmentsDir, `${issued.attachmentId}.pdf`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

      yield* deletePendingAttachment(issued.attachmentId);
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes partial streamed uploads that exceed their signed size", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, Stream.make(new Uint8Array(7)))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("saves uploads and their thread copies read-only", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "clip.mp4",
        mimeType: "video/mp4",
        sizeBytes: 6,
      });
      const claims = yield* validateAttachmentUploadToken(
        issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      if (!claims) throw new Error("Expected upload claims");
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(6))).toEqual({ ok: true });
      const claimed = yield* claimPendingAttachments({
        threadId: "video-thread",
        attachments: [
          {
            type: "file",
            id: ChatAttachmentId.make(issued.attachmentId),
            name: claims.name,
            mimeType: claims.mimeType,
            sizeBytes: 6,
          },
        ],
      });

      const writeBits = (file: string) =>
        fileSystem.stat(file).pipe(Effect.map((info) => info.mode & 0o222));
      expect({
        upload: yield* writeBits(path.join(config.attachmentsDir, `${issued.attachmentId}.mp4`)),
        threadCopy: yield* writeBits(claimed.claimedPaths[0]!),
      }).toEqual({ upload: 0, threadCopy: 0 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a resent inline image read-only, also when resends overlap", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(config.attachmentsDir, "resent.png");
      const bytes = Uint8Array.of(1, 2, 3);
      const store = storeInlineAttachment(file, bytes);
      const overlapping = Effect.all([store, store], { concurrency: 2 });
      const stored = Effect.gen(function* () {
        const { mode } = yield* fileSystem.stat(file);
        return {
          bytes: Uint8Array.from(yield* fileSystem.readFile(file)),
          writeBits: mode & 0o222,
        };
      });

      yield* store;
      yield* overlapping;
      expect(yield* stored).toEqual({ bytes, writeBits: 0 });

      // A write that was cut short leaves a read-only file with only some of the bytes.
      yield* fileSystem.remove(file);
      yield* fileSystem.writeFile(file, Uint8Array.of(1), { mode: 0o444 });
      yield* overlapping;
      expect(yield* stored).toEqual({ bytes, writeBits: 0 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves an inline image read-only when its repair fails", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(config.attachmentsDir, "unrepaired.png");
      yield* fileSystem.writeFile(file, Uint8Array.of(1), { mode: 0o444 });
      const diskFull = PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "writeFile",
      });
      // The first write is denied by the file's mode; the repair's write finds the disk full.
      const failing = FileSystem.FileSystem.of({
        ...fileSystem,
        writeFile: (target, data, options) =>
          fileSystem.writeFile(target, data, options).pipe(Effect.andThen(Effect.fail(diskFull))),
      });

      const error = yield* storeInlineAttachment(file, Uint8Array.of(1, 2, 3)).pipe(
        Effect.provideService(FileSystem.FileSystem, failing),
        Effect.flip,
      );
      expect(error).toBe(diskFull);
      expect((yield* fileSystem.stat(file)).mode & 0o222).toBe(0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("deletes pending uploads without deleting thread-owned copies", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uuid = "00000000-0000-4000-8000-0000000000dd";
      const pendingPath = path.join(config.attachmentsDir, `pending-${uuid}.png`);
      const claimedPath = path.join(config.attachmentsDir, `thread-1-${uuid}.png`);
      yield* fileSystem.writeFileString(pendingPath, "pixels");
      yield* fileSystem.writeFileString(claimedPath, "pixels");

      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`thread-1-${uuid}`);

      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      expect(yield* fileSystem.exists(claimedPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts large uploads in progress against the free disk space", () => {
    const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1;
    // One byte short of two uploads: each needs its size twice, on top of the 1 GiB reserve.
    const freeDiskBytes = sizeBytes * 4 + 1024 ** 3 - 1;
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const largeClaims = Effect.fn(function* (name: string) {
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name,
          mimeType: "video/mp4",
          sizeBytes,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) {
          throw new Error("Expected valid upload claims.");
        }
        return claims;
      });

      // The first upload keeps its whole claim while its bytes arrive.
      const reading = yield* Deferred.make<void>();
      const first = yield* storeAttachmentUpload(
        yield* largeClaims("first.mp4"),
        Stream.make(new Uint8Array(1)).pipe(
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(reading, undefined)).pipe(
              Stream.flatMap(() => Stream.never),
            ),
          ),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reading);

      const second = yield* largeClaims("second.mp4");
      expect(
        yield* storeAttachmentUpload(second, Stream.die("A refused upload must not be read.")),
      ).toMatchObject({ ok: false, status: 507 });

      // An interrupted upload gives its room back, so the next one is read.
      yield* Fiber.interrupt(first);
      expect(yield* storeAttachmentUpload(second, Stream.make(new Uint8Array(1)))).toMatchObject({
        ok: false,
        status: 400,
      });

      // An upload finishing while free disk space is sampled still counts against the sample.
      const sampling = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const paused = yield* storeAttachmentUpload(
        yield* largeClaims("paused.mp4"),
        Stream.die("A refused upload must not be read."),
      ).pipe(
        Effect.provideService(FreeDiskBytes, () =>
          Deferred.succeed(sampling, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(freeDiskBytes),
          ),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(sampling);
      expect(
        yield* storeAttachmentUpload(
          yield* largeClaims("racing.mp4"),
          Stream.make(new Uint8Array(1)),
        ),
      ).toMatchObject({ ok: false, status: 400 });
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(paused)).toMatchObject({ ok: false, status: 507 });
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(
      Effect.provideService(FreeDiskBytes, () => Effect.succeed(freeDiskBytes)),
      Effect.provide(layerTest),
    );
  });
});
