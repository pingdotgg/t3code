import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import { encodeSpeechWav, speechWavSampleBudget } from "@t3tools/shared/speech";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import {
  createGeneratedComposerAttachment,
  removePersistedComposerAttachmentFile,
} from "../../lib/composerImages";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import { appendComposerDraftAttachments } from "../../state/use-composer-drafts";
import { decodeRecording } from "./voiceDestination";

export async function attachVoiceRecording(input: {
  readonly draftKey: string;
  readonly uri: string;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly existingCount: number;
}) {
  const operation = startComposerDraftOperation(input.draftKey);
  const cancelled = () => input.signal.aborted || operation.signal.aborted;
  try {
    const decoded = await decodeRecording(input.uri);
    if (cancelled()) return;
    if (!decoded.length || decoded.length % 2) {
      throw new VoiceTranscriptionError({
        code: "transcription-failed",
        message: m(msg("This recording couldn’t be read. Try recording again.")),
      });
    }
    const maxBytes = clampFileAttachmentUploadBytes(input.maxBytes);
    // The recorder stops at the limit, but audio captured while it stops still has to fit.
    const pcm = decoded.subarray(0, speechWavSampleBudget(maxBytes) * 2);
    const contents = encodeSpeechWav({ s16le: pcm });
    const name = `recording-${Date.now()}.wav`;
    const attachment = await createGeneratedComposerAttachment({
      contents,
      name,
      mimeType: "audio/wav",
      maxBytes,
    });
    if (cancelled()) {
      await removePersistedComposerAttachmentFile(attachment.fileUri);
      return;
    }
    const rejected = appendComposerDraftAttachments(input.draftKey, [attachment], {
      maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount,
    });
    if (rejected) {
      throw new VoiceTranscriptionError({
        code: "transcription-failed",
        message: m(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
        ),
      });
    }
  } finally {
    operation.finish();
  }
}
