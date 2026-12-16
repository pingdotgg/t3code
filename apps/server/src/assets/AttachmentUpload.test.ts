// oxlint-disable-next-line effecttsgo/node-builtin-import -- tests inspect attachment files written on disk.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tests join paths for attachments written on disk.
import * as NodePath from "node:path";
import * as AssetSigner from "./AssetSigner.ts";
import * as AttachmentTransfer from "./AttachmentTransfer.ts";
import * as DocumentText from "../provider/DocumentText.ts";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ATTACHMENT_TRANSFER_CHUNK_BYTES,
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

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
  it.effect(
    "publishes sequential Noise chunks only after the originating socket completes the file",
    () =>
      Effect.gen(function* () {
        const uploads = yield* AttachmentTransfer.makeUploads(yield* Effect.scope);
        const other = yield* AttachmentTransfer.makeUploads(yield* Effect.scope);
        const first = new Uint8Array(ATTACHMENT_TRANSFER_CHUNK_BYTES).fill(0xa5);
        const tail = Uint8Array.of(0xff, 0, 0x80);
        const sizeBytes = first.length + tail.length;
        const { attachmentId } = yield* uploads.begin({
          type: "file",
          name: "report.bin",
          mimeType: "application/octet-stream",
          sizeBytes,
        });
        const read = (offset: number, length?: number) =>
          AttachmentTransfer.readChunk({
            attachmentId,
            offset,
            ...(length === undefined ? {} : { length }),
          });
        expect(
          (yield* other.write({ attachmentId, offset: 0, data: tail }).pipe(Effect.flip))._tag,
        ).toBe("AttachmentTransferError");
        yield* uploads.write({ attachmentId, offset: 0, data: first });
        expect((yield* read(0, 0).pipe(Effect.flip))._tag).toBe("AssetAttachmentNotFoundError");
        for (const [offset, data] of [
          [0, tail],
          [first.length, first],
        ] as const) {
          expect(
            (yield* uploads.write({ attachmentId, offset, data }).pipe(Effect.flip))._tag,
          ).toBe("AttachmentTransferError");
        }
        yield* uploads.write({ attachmentId, offset: first.length, data: tail });
        expect(yield* read(0, 0)).toEqual({ data: new Uint8Array(), totalBytes: sizeBytes });
        expect(Buffer.from((yield* read(0)).data).equals(first)).toBe(true);
        expect((yield* read(first.length - 1)).data).toEqual(Uint8Array.of(0xa5, ...tail));
        expect((yield* read(sizeBytes)).data).toHaveLength(0);
        expect((yield* read(sizeBytes + 1).pipe(Effect.flip))._tag).toBe("AttachmentTransferError");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "releases partially written files and upload slots on cancellation, expiry, and disconnect",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const socket = yield* Scope.fork(yield* Effect.scope);
        const uploads = yield* AttachmentTransfer.makeUploads(socket);
        const active = yield* Effect.forEach(
          Array.from({ length: 8 }),
          () => uploads.begin(uploadInput),
          { concurrency: "unbounded" },
        );
        expect((yield* uploads.begin(uploadInput).pipe(Effect.flip))._tag).toBe(
          "AttachmentTransferError",
        );
        const first = active[0]!;
        const chunk = { ...first, offset: 0, data: Uint8Array.of(1) };
        yield* uploads.write(chunk);
        yield* uploads.remove(first.attachmentId);
        expect((yield* uploads.write(chunk).pipe(Effect.flip))._tag).toBe(
          "AttachmentTransferError",
        );
        const next = yield* uploads.begin(uploadInput);
        yield* uploads.write({ ...chunk, ...next });
        yield* TestClock.adjust(ATTACHMENT_UPLOAD_URL_TTL_MS);
        expect(
          (yield* uploads.write({ ...next, offset: 1, data: Uint8Array.of(2) }).pipe(Effect.flip))
            ._tag,
        ).toBe("AttachmentTransferError");
        const last = yield* uploads.begin(uploadInput);
        yield* uploads.write({ ...chunk, ...last });
        yield* Scope.close(socket, Exit.void);
        expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
        expect(
          (yield* uploads.write({ ...last, offset: 1, data: Uint8Array.of(2) }).pipe(Effect.flip))
            ._tag,
        ).toBe("AttachmentTransferError");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads bounded ranges of existing attachments larger than the upload limit", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const attachmentId = "legacy-image";
      const path = NodePath.join(config.attachmentsDir, attachmentId + ".bin");
      const size = 50 * 1024 * 1024 + 3;
      NodeFS.writeFileSync(path, "");
      NodeFS.truncateSync(path, size);
      expect(yield* AttachmentTransfer.readChunk({ attachmentId, offset: size - 2 })).toEqual({
        data: Uint8Array.of(0, 0),
        totalBytes: size,
      });
    }).pipe(Effect.provide(layerTest)),
  );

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
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            cells: [{ cell_type: "markdown", source: ["# Cargo\n", "Violet crates: 19"] }],
          }),
        );
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name: "cargo.ipynb",
          mimeType: "application/x-ipynb+json",
          sizeBytes: bytes.length,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) throw new Error("Expected upload claims");
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        const filePath = path.join(config.attachmentsDir, `${issued.attachmentId}.ipynb`);
        const sidecar = extractedTextPath(filePath);
        expect(yield* fileSystem.readFileString(sidecar)).toContain("Violet crates: 19");
        const replacement = new TextEncoder().encode(
          new TextDecoder().decode(bytes).replace("Violet crates: 19", "Violet crates: 28"),
        );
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
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(
      Effect.provideService(FreeDiskBytes, () => Effect.succeed(freeDiskBytes)),
      Effect.provide(layerTest),
    );
  });
});
