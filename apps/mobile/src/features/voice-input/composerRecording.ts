import { Directory, File, Paths } from "expo-file-system";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { speechWav, SPEECH_WAV_HEADER_BYTES } from "@t3tools/shared/speech";
import { COMPOSER_ATTACHMENT_DIRECTORY } from "../../lib/composerAttachmentFiles";
import { uuidv4 } from "../../lib/uuid";
import {
  appendComposerDraftAttachments,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import { decodeVoiceRecording } from "./voiceDestination";
import { createVoiceInputTarget, type VoiceInputSession } from "./voiceInputSession";

export async function saveComposerRecording(input: {
  uri: string;
  signal: AbortSignal;
  draftKey: string;
  selection: { end: number };
  maxBytes: number;
  maxAttachments: number;
}) {
  const { signal, draftKey } = input;
  const pcm = await decodeVoiceRecording(input.uri);
  const sizeBytes = pcm.byteLength + SPEECH_WAV_HEADER_BYTES;
  if (signal.aborted || !pcm.length || pcm.length % 2 || sizeBytes > input.maxBytes) return false;
  const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  const id = uuidv4();
  const name = "recording.wav";
  const file = new File(directory, `${id}-${name}`);
  let attached = false;
  try {
    file.create();
    await file.write(speechWav(pcm));
    if (signal.aborted) return false;
    const text = getComposerDraftSnapshot(draftKey).text;
    const cursor = input.selection.end;
    attached =
      appendComposerDraftAttachments(
        draftKey,
        [
          {
            id,
            type: "file",
            name,
            mimeType: "audio/wav",
            nativeAudio: true,
            sizeBytes,
            fileUri: file.uri,
          },
        ],
        {
          appendReference: true,
          insertion: { text, start: cursor, end: cursor },
          maxAttachments: input.maxAttachments,
        },
      ) === 0;
    return attached;
  } finally {
    if (!attached && file.exists) file.delete();
  }
}

export function transcribeComposerRecording(
  session: VoiceInputSession,
  draftKey: string,
  attachmentId: string,
  uri: string,
) {
  const draft = getComposerDraftSnapshot(draftKey);
  const record = draft.context?.records.find(
    (entry) =>
      entry.kind === "file" && "attachmentId" in entry && entry.attachmentId === attachmentId,
  );
  const range = collectComposerContextReferences(draft.text).find(
    (ref) => ref.contextId === record?.contextId,
  );
  if (!range) return;
  const target = createVoiceInputTarget(
    draftKey,
    () => {
      const current = getComposerDraftSnapshot(draftKey);
      return current.attachments.some((file) => file.id === attachmentId) ? current.text : null;
    },
    (text, selection) => {
      setComposerDraftText(draftKey, text);
      rememberComposerDraftSelection(draftKey, text, selection);
    },
    { start: range.start, end: range.end },
  );
  void session.start(target, {
    kind: "transcribe",
    open: async () => {
      // The voice controller deletes its input on completion or cancellation. The draft owns the original.
      const copy = new File(Paths.cache, `${uuidv4()}.wav`);
      await new File(uri).copy(copy);
      return copy.uri;
    },
  });
}
