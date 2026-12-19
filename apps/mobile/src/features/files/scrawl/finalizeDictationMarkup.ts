import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";

import {
  persistComposerAttachmentFile,
  removePersistedComposerAttachmentFile,
  type DraftComposerImageAttachment,
} from "../../../lib/composerImages";
import { uuidv4 } from "../../../lib/uuid";
import type { VoiceTranscriptFinalizer } from "../../voice-input/voiceInputSession";
import { releaseScrawlCapture } from "./ScrawlCanvas";
import {
  formatDictationMarkupText,
  groupMarkupStrokesIntoTiles,
  MARKUP_MOSAIC_FILENAME,
} from "./dictationMarkup";
import { dictationMarkupStore, type DictationMarkupStore } from "./dictationMarkupStore";

type Transcript = Parameters<VoiceTranscriptFinalizer>[0];

export async function composeDictationMarkup(
  input: Transcript & {
    readonly store: DictationMarkupStore;
    readonly ownerKey: string;
    readonly htmlName?: string;
  },
): Promise<{ text: string; attachment: DraftComposerImageAttachment | null }> {
  const { store, ownerKey, signal } = input;
  const { origin } = store.getSnapshot();
  const assertCurrent = () => {
    if (signal.aborted || store.getSnapshot().origin !== origin)
      throw new Error("Markup mosaic capture aborted");
  };
  let capturedUri: string | null = null;
  let persistedUri: string | null = null;
  try {
    await store.waitForPendingCaptures(ownerKey);
    assertCurrent();
    const session = store.snapshotForOwner(ownerKey);
    const tiles = session ? groupMarkupStrokesIntoTiles(session.strokes, session.screens) : [];
    const text = formatDictationMarkupText({ ...input, tiles });
    if (!tiles.length) return { text, attachment: null };
    const captured = await store.renderMosaic(tiles, signal);
    capturedUri = captured.uri;
    assertCurrent();
    persistedUri = await persistComposerAttachmentFile(
      captured.uri,
      MARKUP_MOSAIC_FILENAME,
      PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    );
    assertCurrent();
    return {
      text,
      attachment: {
        id: uuidv4(),
        type: "image",
        name: MARKUP_MOSAIC_FILENAME,
        mimeType: "image/jpeg",
        sizeBytes: captured.sizeBytes,
        fileUri: persistedUri,
        previewUri: persistedUri,
      },
    };
  } catch (error) {
    if (persistedUri) await removePersistedComposerAttachmentFile(persistedUri);
    throw error;
  } finally {
    if (capturedUri) releaseScrawlCapture(capturedUri);
    if (store.getSnapshot().origin === origin) store.clearSession(ownerKey);
  }
}

export async function finalizeDictationMarkup(
  input: Transcript & { readonly draftKey: string },
): ReturnType<VoiceTranscriptFinalizer> {
  const { text, attachment } = await composeDictationMarkup({
    ...input,
    store: dictationMarkupStore,
    ownerKey: input.draftKey,
  });
  if (!attachment) return null;
  return {
    text,
    attachment,
    discard: () => {
      if (attachment.fileUri) void removePersistedComposerAttachmentFile(attachment.fileUri);
    },
  };
}
