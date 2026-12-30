import { type ChatFileAttachment, type ChatImageAttachment } from "../../types";
import type {
  ComposerContextRecord,
  KnownComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";
import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";
import type { MessageResolver } from "~/i18n/messages";
import { asKnownContextRecord } from "~/lib/composerContextRecords";

export function userMessageFileLabel(
  file: Pick<ChatFileAttachment, "name" | "source">,
  resolve: MessageResolver = mSource,
) {
  return file.source?._tag === "pasted-text" ? resolve(msg("Pasted text")) : file.name;
}

const LONE_IMAGE_MAX_HEIGHT_PX = 192;
/** Keeps a sliver of an image tappable; past it the whole image still shows, letterboxed. */
export const LONE_IMAGE_MIN_SIDE_PX = 24;

/** A lone image's frame in a wide column: its own shape, at most 192px tall and never upscaled. */
export function loneImageFrameSize(natural: { width: number; height: number }) {
  const height = Math.min(natural.height, LONE_IMAGE_MAX_HEIGHT_PX);
  const width = Math.max(
    (height * natural.width) / natural.height,
    Math.min(LONE_IMAGE_MIN_SIDE_PX, natural.width),
  );
  return { width, height };
}

/** The minimum matches the 32px play button so thin clips keep an unclipped tap target. */
export const LONE_VIDEO_LIMITS = { maxWidth: 320, maxHeight: 240, minSide: 32 };

const VIDEO_SIZES_STORAGE_KEY = "t3code.messageVideoSizes";
const MAX_STORED_VIDEO_SIZES = 200;
const VideoSide = Schema.Finite.check(Schema.isGreaterThan(0));
const StoredVideoSizes = Schema.Array(
  Schema.Struct({ id: Schema.String, width: VideoSide, height: VideoSide }),
);

function readStoredVideoSizes() {
  try {
    return getLocalStorageItem(VIDEO_SIZES_STORAGE_KEY, StoredVideoSizes) ?? [];
  } catch (error) {
    console.error(error);
    return [];
  }
}

/** Attachments carry no dimensions; a size measured earlier keeps the row from jumping when it loads again. */
export function readVideoSize(id: string) {
  return readStoredVideoSizes().find((entry) => entry.id === id) ?? null;
}

export function writeVideoSize(id: string, { width, height }: { width: number; height: number }) {
  const stored = readStoredVideoSizes();
  const known = stored.find((entry) => entry.id === id);
  if (known?.width === width && known.height === height) return;
  const others = stored.filter((entry) => entry !== known);
  try {
    setLocalStorageItem(
      VIDEO_SIZES_STORAGE_KEY,
      [{ id, width, height }, ...others].slice(0, MAX_STORED_VIDEO_SIZES),
      StoredVideoSizes,
    );
  } catch (error) {
    console.error(error);
  }
}

/** An annotation owns only the screenshot its record names; messages from before structured context matched by file name. */
export function resolvePreviewAnnotationImage(input: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  recordsById: ReadonlyMap<string, ComposerContextRecord>;
  userImages: ReadonlyArray<ChatImageAttachment>;
  legacy: boolean;
}): ChatImageAttachment | null {
  if (input.record.screenshotContextId) {
    const screenshotRecord = asKnownContextRecord(
      input.recordsById.get(input.record.screenshotContextId),
    );
    return screenshotRecord?.kind === "image"
      ? (input.userImages.find((image) => image.id === screenshotRecord.attachmentId) ?? null)
      : null;
  }
  if (!input.legacy) return null;
  return (
    input.userImages.find(
      (image) => image.name === `preview-annotation-${input.record.annotationId}.png`,
    ) ?? null
  );
}
