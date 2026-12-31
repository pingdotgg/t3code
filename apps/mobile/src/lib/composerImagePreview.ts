import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import type { DraftComposerImageAttachment } from "./composerImages";

const PREVIEW_CACHE_DIRECTORY = "t3-composer-previews";

async function materializeDataUrlPreview(id: string, dataUrl: string): Promise<string | null> {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const { Directory, File, Paths } = await import("expo-file-system");
  const mimeType = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? "image/jpeg";
  const extension = (mimeType.split("/")[1] ?? "jpg").replace("jpeg", "jpg");
  const directory = new Directory(Paths.cache, PREVIEW_CACHE_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, `${id}.${extension}`);
  if (file.exists) return file.uri;
  // Write beside the cache entry and move it in, so a failed or interrupted write is never reused.
  const partial = new File(directory, `${id}.${extension}.partial`);
  if (partial.exists) partial.delete();
  partial.create();
  try {
    await partial.write(dataUrl.slice(comma + 1), { encoding: "base64" });
  } catch (error) {
    partial.delete();
    throw error;
  }
  await partial.move(file);
  return file.uri;
}

const inFlightPreviews = new Map<string, Promise<string | null>>();

// A render reads the atom before its effect subscribes, so the registry can drop and rebuild it
// mid-write; a second writer would delete the first one's partial file and fail its own move.
function materializePreviewOnce(id: string, dataUrl: string): Promise<string | null> {
  const pending = inFlightPreviews.get(id);
  if (pending) return pending;
  const next = materializeDataUrlPreview(id, dataUrl).finally(() => inFlightPreviews.delete(id));
  inFlightPreviews.set(id, next);
  return next;
}

class ImagePreviewCacheError extends Schema.TaggedError<ImagePreviewCacheError>()(
  "ImagePreviewCacheError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not cache an image preview.";
  }
}

/**
 * Keyed by attachment id only: the cached file is named by id, and an upload
 * reference landing on the same draft must not restart materialization and
 * blank the preview. Hashing the id also avoids rehashing a multi-megabyte data URL.
 */
export class MaterializedPreviewKey implements Equal.Equal {
  constructor(readonly attachment: DraftComposerImageAttachment) {}
  [Equal.symbol](that: unknown): boolean {
    return that instanceof MaterializedPreviewKey && that.attachment.id === this.attachment.id;
  }
  [Hash.symbol](): number {
    return Hash.string(this.attachment.id);
  }
}

export const materializedPreviewAtom = Atom.family(({ attachment }: MaterializedPreviewKey) =>
  Atom.make(
    Effect.tryPromise({
      try: () => materializePreviewOnce(attachment.id, attachment.previewUri),
      catch: (cause) => new ImagePreviewCacheError({ cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("[composer-attachments] could not cache an image preview", error).pipe(
          Effect.as(null),
        ),
      ),
    ),
  ).pipe(Atom.withLabel(`composer-image-preview:${attachment.id}`)),
);
