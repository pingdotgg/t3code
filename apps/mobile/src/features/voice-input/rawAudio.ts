import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import {
  encodeSpeechWavParts,
  m4aRecordingName,
  type SelectableAudioModel,
} from "@t3tools/shared/speech";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { File } from "expo-file-system";
import { msg } from "gt-react-native";

import {
  isComposerFileValidationError,
  createComposerFileAttachment,
  createGeneratedComposerAttachment,
  removePersistedComposerAttachmentFile,
  type DraftComposerFileAttachment,
} from "../../lib/composerImages";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import { appendComposerDraftAttachments } from "../../state/use-composer-drafts";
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
  readonly isDraftCurrent: () => boolean;
}) {
  const operation = startComposerDraftOperation(input.draftKey);
  const cancelled = () => input.signal.aborted || operation.signal.aborted;
  const attachments: DraftComposerFileAttachment[] = [];
  const discard = () =>
    Promise.all(attachments.map(({ fileUri }) => removePersistedComposerAttachmentFile(fileUri)));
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
    if (name && new File(input.uri).size <= maxBytes) {
      attachments.push(
        await createComposerFileAttachment({
          uri: input.uri,
          name,
          mimeType: "audio/mp4",
          sizeBytes: null,
          maxBytes,
        }),
      );
    } else {
      const pcm = await decodeRecording(input.uri);
      if (cancelled()) return "cancelled" as const;
      if (!pcm.length || pcm.length % 2) {
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
        });
      }
      const recordedAt = Date.now();
      for (const contents of encodeSpeechWavParts(pcm, maxBytes)) {
        attachments.push(
          await createGeneratedComposerAttachment({
            contents,
            name: `recording-${recordedAt + attachments.length}.wav`,
            mimeType: "audio/wav",
            maxBytes,
          }),
        );
        if (cancelled()) break;
      }
    }
    if (cancelled() || !input.isDraftCurrent()) {
      await discard();
      return "cancelled" as const;
    }
    // Sending checks the attachment count, so a full draft never costs the recording.
    appendComposerDraftAttachments(input.draftKey, attachments, {
      restore: true,
      addition: operation.addition,
    });
  } catch (error) {
    await discard();
    if (isComposerFileValidationError(error)) {
      throw new VoiceTranscriptionError({ code: "transcription-failed", message: error.message });
    }
    throw error;
  } finally {
    operation.finish();
  }
}
