import type { AssetImageDimensions } from "@t3tools/contracts/assets";
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";
import { mediaFileRevision, readUnchangedMediaFile } from "./MediaFile.ts";
import { openViewedImage } from "./MessageMediaSizes.ts";

interface ViewedImageInput {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly viewedPath: string;
  readonly output: unknown;
  readonly startedAt: DateTime.Utc | null;
  readonly workspaceRoot: string;
}

interface KeptViewedImage {
  readonly dimensions: AssetImageDimensions | null;
  /** The copy's attachment id. Reads of a file that did not change in between share it. */
  readonly snapshotId: string | null;
}

/** Keeps the pictures tools open, because agents rewrite and delete the files they look at. */
export class ViewedImageSnapshots extends Context.Service<
  ViewedImageSnapshots,
  {
    /** Returns once the file is open and its size read; the copy is made in the background. */
    readonly keep: (input: ViewedImageInput) => Effect.Effect<KeptViewedImage | null>;
    /** The copy's file, once a copy in progress is done. Null when there is none. */
    readonly resolve: (snapshotId: string, viewedPath: string) => Effect.Effect<string | null>;
    /** Stops copies in progress, so none lands after its thread's or run's files are removed. */
    readonly discard: (snapshotIds: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("t3/assets/ViewedImageSnapshots") {}

const receivedImage = (output: unknown) => {
  const image = toolOutputImages(output)[0];
  return image?.data === undefined || image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
    ? null
    : { data: image.data, extension: inferImageExtension({ mimeType: image.mimeType }) };
};

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
    | ServerConfig.ServerConfig
  >();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const copies = new Map<string, Fiber.Fiber<unknown, unknown>>();

  const attachmentPath = (relativePath: string) =>
    resolveAttachmentRelativePath({ attachmentsDir, relativePath });
  const exists = (file: string) => fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));

  const store = Effect.fn("ViewedImageSnapshots.store")(function* (
    snapshotId: string,
    extension: string,
    read: Effect.Effect<Uint8Array | null>,
  ) {
    const finalPath = attachmentPath(`${snapshotId}${extension}`);
    const partPath = attachmentPath(`${snapshotId}${extension}.${yield* random.uuidV4()}.part`);
    if (finalPath === null || partPath === null) return false;
    if (yield* exists(finalPath)) return true;
    const bytes = yield* read;
    if (bytes === null || bytes.byteLength === 0) return false;
    yield* fileSystem.writeFile(partPath, bytes).pipe(
      // Interrupting a rename does not stop it, so `discard` must wait for one that has begun.
      Effect.andThen(Effect.uninterruptible(fileSystem.rename(partPath, finalPath))),
      Effect.onError(() => fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)),
    );
    return true;
  });

  const openAndCopy = Effect.fn("ViewedImageSnapshots.openAndCopy")(function* (
    input: ViewedImageInput,
    opened: Deferred.Deferred<KeptViewedImage | null>,
  ) {
    const image = yield* openViewedImage(input.viewedPath, input.workspaceRoot);
    if (image === null) return;
    const { canonicalPath, dimensions, file } = image;
    const extension = path.extname(canonicalPath).toLowerCase();
    const canCopyFile =
      file !== null &&
      SAFE_IMAGE_FILE_EXTENSIONS.has(extension) &&
      file.info.size <= BigInt(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
    // Clients draw a .svg path as SVG, which a provider's raster copy is not.
    const received = extension === ".svg" ? null : receivedImage(input.output);
    // Providers shrink what they send the model, so prefer the file while it is surely the one
    // read. A copy or a move can keep an old mtime, but not the ctime.
    const isFileRead =
      file !== null &&
      (received === null ||
        (input.startedAt !== null &&
          Math.max(Number(file.info.mtimeMs), Number(file.info.ctimeMs)) <=
            DateTime.toEpochMillis(input.startedAt)));
    const snapshotId =
      canCopyFile || received !== null
        ? createDeterministicAttachmentId(
            input.threadId,
            // The revision names the picture without reading it.
            `viewed-image:${isFileRead ? mediaFileRevision(file.info) : input.itemId}`,
          )
        : null;
    if (snapshotId === null || copies.has(snapshotId)) {
      yield* Deferred.succeed(opened, { dimensions, snapshotId });
      return;
    }
    copies.set(snapshotId, Fiber.getCurrent()!);
    yield* Effect.gen(function* () {
      yield* Deferred.succeed(opened, { dimensions, snapshotId });
      // The live asset route refuses these files, so neither they nor the provider's copy is kept.
      const isServerInternalPath = yield* makeIsServerInternalPath;
      if (yield* isServerInternalPath(canonicalPath)) return;
      const stored =
        isFileRead &&
        canCopyFile &&
        (yield* store(
          snapshotId,
          extension,
          readUnchangedMediaFile(canonicalPath, file).pipe(Effect.orElseSucceed(() => null)),
        ));
      if (stored || received === null) return;
      yield* store(
        snapshotId,
        received.extension,
        Effect.sync(() => Buffer.from(received.data, "base64")),
      );
    }).pipe(Effect.ensuring(Effect.sync(() => copies.delete(snapshotId))));
  });

  const keep = Effect.fn("ViewedImageSnapshots.keep")(function* (input: ViewedImageInput) {
    const opened = yield* Deferred.make<KeptViewedImage | null>();
    const copy = yield* openAndCopy(input, opened).pipe(
      Effect.scoped,
      Effect.provideContext(context),
      Effect.catch((cause) =>
        Effect.logWarning("Could not keep a copy of a viewed image.", { cause }),
      ),
      Effect.ensuring(Deferred.succeed(opened, null)),
      Effect.forkIn(scope),
    );
    const kept = yield* Deferred.await(opened).pipe(Effect.timeoutOption("2 seconds"));
    // A stuck file open finishes uninterruptibly, so nothing waits for the interruption.
    if (Option.isNone(kept)) yield* Effect.forkIn(Fiber.interrupt(copy), scope);
    return Option.getOrNull(kept);
  });

  const resolve = Effect.fn("ViewedImageSnapshots.resolve")(function* (
    snapshotId: string,
    viewedPath: string,
  ) {
    // Only a file attachment's id names an extension, and those can be documents.
    if (parseAttachmentFileExtension(snapshotId) !== null) return null;
    const copy = copies.get(snapshotId);
    if (copy) yield* Fiber.await(copy).pipe(Effect.timeoutOption("2 seconds"));
    // Nearly every copy has its file's extension. The full lookup tries each one, blocking.
    const extension = path.extname(viewedPath).toLowerCase();
    const likely = SAFE_IMAGE_FILE_EXTENSIONS.has(extension)
      ? attachmentPath(`${snapshotId}${extension}`)
      : null;
    return likely !== null && (yield* exists(likely))
      ? likely
      : resolveAttachmentPathById({ attachmentsDir, attachmentId: snapshotId });
  });

  const discard = Effect.fn("ViewedImageSnapshots.discard")(function* (
    snapshotIds: ReadonlyArray<string>,
  ) {
    const running = snapshotIds.flatMap((snapshotId) => copies.get(snapshotId) ?? []);
    if (running.length === 0) return;
    // An interrupted copy cannot land any more, so one stuck closing its file is not waited for.
    yield* Fiber.interruptAll(running).pipe(Effect.timeoutOption("2 seconds"));
  });

  return ViewedImageSnapshots.of({ keep, resolve, discard });
});

export const layer = Layer.effect(ViewedImageSnapshots, make);
