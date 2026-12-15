// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest takes whole buffers; a recording is hashed while it is copied.
import * as NodeCrypto from "node:crypto";

import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { openMediaFile, streamMediaFile } from "../../assets/MediaFile.ts";
import * as ServerConfig from "../../config.ts";

/** The file to keep is gone, or is not an ordinary file. Trying again would not help. */
export class ArtifactFileMissingError extends Schema.TaggedError<ArtifactFileMissingError>()(
  "ArtifactFileMissingError",
  { path: Schema.String },
) {
  override get message(): string {
    return "The file to keep is not there.";
  }
}

/** The file is there but could not be read, which can pass. */
export class ArtifactFileReadError extends Schema.TaggedError<ArtifactFileReadError>()(
  "ArtifactFileReadError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The file to keep could not be read.";
  }
}

export interface StagedBytes {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Moorage Next's own copy of every kept file, named after its content so the same bytes are on the
 * disk once. It never points into T3 Code's folders, which T3 Code deletes from.
 */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const root = path.join(config.stateDir, "moorage", "artifacts");
  const stagingDir = path.join(root, "incoming");
  const heldDir = path.join(root, "held");

  // A crash leaves a half copy here; the file it came from is tried again.
  yield* fileSystem.remove(stagingDir, { recursive: true, force: true });
  yield* fileSystem.makeDirectory(stagingDir, { recursive: true });
  yield* fileSystem.makeDirectory(heldDir, { recursive: true });

  /** Null for anything that is not a SHA-256, so no caller can name another file. */
  const pathOf = (sha256: string) =>
    SHA256_PATTERN.test(sha256) ? path.join(root, sha256.slice(0, 2), sha256) : null;

  /** Copies a file beside the kept ones, hashing as it goes. The copy goes when the scope closes. */
  const stage = Effect.fn("ArtifactBytes.stage")(function* (filePath: string) {
    const missing = new ArtifactFileMissingError({ path: filePath });
    const canonical = yield* fileSystem.realPath(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.fail(missing),
      ),
    );
    const unreadable = (cause: unknown) => new ArtifactFileReadError({ path: filePath, cause });
    const source = yield* openMediaFile(canonical).pipe(Effect.mapError(unreadable));
    if (source === null) return yield* missing;
    const stagedPath = path.join(stagingDir, yield* random.uuidV4());
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(stagedPath, { force: true }).pipe(Effect.ignore),
    );
    const target = yield* fileSystem.open(stagedPath, { flag: "wx" });
    const hash = NodeCrypto.createHash("sha256");
    let sizeBytes = 0;
    const content = source.info.size === 0n ? null : streamMediaFile(source, 0n, source.info.size);
    if (content !== null) {
      yield* Stream.runForEach(Stream.mapError(content, unreadable), (chunk) => {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        return target.writeAll(chunk);
      });
    }
    // The record is written next and lasts; without this a power cut could leave it an empty file.
    yield* target.sync;
    return { path: stagedPath, sha256: hash.digest("hex"), sizeBytes } satisfies StagedBytes;
  });

  const settle = Effect.fn("ArtifactBytes.settle")(function* (staged: StagedBytes) {
    const target = path.join(root, staged.sha256.slice(0, 2), staged.sha256);
    if (yield* fileSystem.exists(target)) return;
    yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
    yield* fileSystem.rename(staged.path, target);
  });

  const remove = Effect.fn("ArtifactBytes.remove")(function* (sha256: string) {
    const target = pathOf(sha256);
    if (target !== null) yield* fileSystem.remove(target, { force: true });
  });

  /** The SHA-256 of a text that names content without being a file of its own. */
  const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

  return { heldDir, pathOf, stage, settle, remove, digest };
});
export type ArtifactBytes = Effect.Success<typeof make>;
