import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { voiceReferenceInsertion } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  VoiceTranscriptionError,
  type VoiceDraftSnapshot,
} from "@t3tools/client-runtime/voice-input";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import {
  encodeSpeechWav,
  m4aRecordingName,
  type SelectableAudioModel,
} from "@t3tools/shared/speech";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { getMessages, msg } from "gt-react-native";

import {
  isComposerFileValidationError,
  createComposerFileAttachment,
  createGeneratedComposerAttachment,
  removePersistedComposerAttachmentFile,
} from "../../lib/composerImages";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import {
  appendComposerDraftAttachments,
  getComposerDraftSnapshot,
} from "../../state/use-composer-drafts";
import { decodeRecording } from "./voiceDestination";

export async function attachVoiceRecording(input: {
  readonly draftKey: string;
  readonly uri: string;
  readonly driver: string | undefined;
  readonly selectableModels: readonly SelectableAudioModel[];
  readonly capabilities: object | undefined;
  readonly durationMillis: number | undefined;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly draft: VoiceDraftSnapshot | undefined;
  readonly readExistingCount: () => number | null;
}) {
  const operation = startComposerDraftOperation(input.draftKey);
  const cancelled = () => input.signal.aborted || operation.signal.aborted;
  try {
    const maxBytes = clampFileAttachmentUploadBytes(input.maxBytes);
    const name = m4aRecordingName(
      input.uri,
      input.driver,
      input.durationMillis,
      Date.now(),
      input.capabilities,
      input.selectableModels,
    );
    const attachment = name
      ? await createComposerFileAttachment({
          uri: input.uri,
          name,
          mimeType: "audio/mp4",
          sizeBytes: null,
          maxBytes,
        })
      : await createWavAttachment(input.uri, maxBytes, cancelled);
    if (!attachment) return "cancelled" as const;
    const existingCount = input.readExistingCount();
    if (cancelled() || existingCount === null) {
      await removePersistedComposerAttachmentFile(attachment.fileUri);
      return "cancelled" as const;
    }
    const rejected = appendComposerDraftAttachments(input.draftKey, [attachment], {
      appendReference: true,
      insertion: voiceReferenceInsertion(
        input.draft,
        getComposerDraftSnapshot(input.draftKey).text,
      ),
      maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - existingCount,
    });
    if (rejected) {
      throw new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
        ),
      });
    }
  } catch (error) {
    if (isComposerFileValidationError(error)) {
      throw new VoiceTranscriptionError({ code: "transcription-failed", message: error.message });
    }
    throw error;
  } finally {
    operation.finish();
  }
}

async function createWavAttachment(uri: string, maxBytes: number, cancelled: () => boolean) {
  const pcm = await decodeRecording(uri);
  if (cancelled()) return null;
  if (!pcm.length || pcm.length % 2) {
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
    });
  }
  const contents = encodeSpeechWav({ s16le: pcm });
  const name = `recording-${Date.now()}.wav`;
  if (contents.byteLength > maxBytes) {
    const m = await getMessages();
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: fileAttachmentTooLargeMessage(m(msg("Audio")), maxBytes, m),
    });
  }
  return createGeneratedComposerAttachment({
    contents,
    name,
    mimeType: "audio/wav",
    maxBytes,
  });
}
