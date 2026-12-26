import type { AssetImageDimensions } from "@t3tools/contracts/assets";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
  parseAttachmentUuid,
} from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";
import {
  HEADER_IMAGE_EXTENSIONS,
  mediaFileRevision,
  readImageDimensionsFromHeader,
  readUnchangedMediaFile,
} from "./MediaFile.ts";
import { openViewedImage } from "./MessageMediaSizes.ts";

interface ViewedImageInput {
  readonly threadId: ThreadId;
  readonly viewedPath: string;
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
    /** Returns once a new picture is read into memory; it is written to disk in the background. */
    readonly keep: (input: ViewedImageInput) => Effect.Effect<KeptViewedImage | null>;
    /** The copy's file, once a copy in progress is done. Null when there is none. */
    readonly resolve: (
      snapshotId: string,
      viewedPath: string,
    ) => Effect.Effect<{
      readonly path: string;
      readonly dimensions: AssetImageDimensions | null;
    } | null>;
  }
>()("t3/assets/ViewedImageSnapshots") {}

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
  const copies = new Map<string, Deferred.Deferred<void>>();

  // A copy is named by its id and the viewed path's extension, so no lookup has to search for it.
  const copyPath = (snapshotId: string, viewedPath: string) => {
    const extension = path.extname(viewedPath).toLowerCase();
    return SAFE_IMAGE_FILE_EXTENSIONS.has(extension)
      ? resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${snapshotId}${extension}` })
      : null;
  };

  const openAndCopy = Effect.fn("ViewedImageSnapshots.openAndCopy")(function* (
    input: ViewedImageInput,
    opened: Deferred.Deferred<KeptViewedImage | null>,
  ) {
    const image = yield* openViewedImage(input.viewedPath, input.workspaceRoot);
    if (image === null) return;
    const { canonicalPath, dimensions, file } = image;
    const snapshotId =
      file !== null &&
      file.info.size > 0n &&
      file.info.size <= BigInt(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)
        ? // The revision names the picture without reading it.
          createDeterministicAttachmentId(
            input.threadId,
            `viewed-image:${mediaFileRevision(file.info)}`,
          )
        : null;
    const finalPath = snapshotId === null ? null : copyPath(snapshotId, input.viewedPath);
    if (file === null || snapshotId === null || finalPath === null) {
      yield* Deferred.succeed(opened, { dimensions, snapshotId: null });
      return;
    }
    if (copies.has(snapshotId)) {
      yield* Deferred.succeed(opened, { dimensions, snapshotId });
      return;
    }
    const copied = yield* Deferred.make<void>();
    copies.set(snapshotId, copied);
    yield* Effect.gen(function* () {
      if (yield* fileSystem.exists(finalPath)) {
        yield* Deferred.succeed(opened, { dimensions, snapshotId });
        return;
      }
      // Read before the tool's result goes on, since the agent may rewrite the file right after
      // it. A file that already changed gets no id, so its read shows the file.
      const bytes = yield* readUnchangedMediaFile(canonicalPath, file);
      yield* Deferred.succeed(opened, {
        dimensions,
        snapshotId: bytes === null ? null : snapshotId,
      });
      if (bytes === null) return;
      // The live asset route refuses these files, so no copy of one is kept either.
      if (yield* (yield* makeIsServerInternalPath)(canonicalPath)) return;
      const partPath = `${finalPath}.${yield* random.uuidV4()}.part`;
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFile(partPath, bytes).pipe(
        Effect.andThen(fileSystem.rename(partPath, finalPath)),
        Effect.onError(() => fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)),
      );
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          copies.delete(snapshotId);
          return Deferred.succeed(copied, undefined);
        }),
      ),
    );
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
    // A stalled read (an unresponsive mount) must not hold the run's event stream.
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
    if (parseAttachmentUuid(snapshotId) === null || parseAttachmentFileExtension(snapshotId)) {
      return null;
    }
    const expectedPath = copyPath(snapshotId, viewedPath);
    if (expectedPath === null) return null;
    // Without this, a client that asks during the copy would be given the file, which can change.
    const copied = copies.get(snapshotId);
    if (copied) yield* Deferred.await(copied).pipe(Effect.timeoutOption("2 seconds"));
    // Also the existence check; the attachments directory may be a symlink.
    const copy = yield* fileSystem.realPath(expectedPath).pipe(Effect.orElseSucceed(() => null));
    if (copy === null) return null;
    return {
      path: copy,
      dimensions: HEADER_IMAGE_EXTENSIONS.has(path.extname(copy))
        ? yield* readImageDimensionsFromHeader(copy)
        : null,
    };
  });

  return ViewedImageSnapshots.of({ keep, resolve });
});

export const layer = Layer.effect(ViewedImageSnapshots, make);
