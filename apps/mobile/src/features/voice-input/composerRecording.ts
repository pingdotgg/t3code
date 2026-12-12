import { Directory, File, Paths } from "expo-file-system";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { speechWav, SPEECH_WAV_HEADER_BYTES } from "@t3tools/shared/speech";
import { COMPOSER_ATTACHMENT_DIRECTORY } from "../../lib/composerAttachmentFiles";
import { activeComposerDraftKey, getQueuedRunEdit } from "../../state/queued-run-edit";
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
  text: string;
  cursor: number;
  editThreadKey: string | null;
  maxBytes: number;
  maxAttachments: number;
}) {
  const { signal, editThreadKey, text, cursor } = input;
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
    // A queued run can start while the take is encoding. Recover it into the thread's draft.
    const draftKey = editThreadKey
      ? activeComposerDraftKey(editThreadKey, input.draftKey, getQueuedRunEdit(editThreadKey))
      : input.draftKey;
    const insertion =
      draftKey === input.draftKey ? { text, start: cursor, end: cursor } : undefined;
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
          ...(insertion ? { insertion, maxAttachments: input.maxAttachments } : {}),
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
  owner: { label: string; open: () => void },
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
  void session.start(
    { ...target, ...owner },
    {
      kind: "transcribe",
      open: async () => {
        // The voice controller deletes its input on completion or cancellation. The draft owns the original.
        const copy = new File(Paths.cache, `${uuidv4()}.wav`);
        await new File(uri).copy(copy);
        return copy.uri;
      },
    },
  );
}
