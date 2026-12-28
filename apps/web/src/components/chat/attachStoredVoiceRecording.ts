import type { AttachmentAddition } from "@t3tools/client-runtime/state/attachments";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import {
  composerTargetKey,
  resolveLiveComposerDraftTarget,
  type ComposerFileAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { recordingFile } from "../files/voiceWaveform";
import { countPreparingComposerImages } from "./preparingComposerImages";

/** The original editor may now be answering a question. Only touch the recording's own draft. */
export function attachStoredVoiceRecording(input: {
  readonly target: ComposerThreadTarget;
  readonly wav: Uint8Array<ArrayBuffer>;
  readonly addition: AttachmentAddition;
  readonly readFileStagingLimit: () => number | null;
  readonly pendingImports: ReadonlyMap<string, number>;
}) {
  const live = resolveLiveComposerDraftTarget(input.target);
  if (!live) return false;
  const limit = input.readFileStagingLimit();
  if (limit === null || input.wav.byteLength > limit) return false;
  const store = useComposerDraftStore.getState();
  const key = composerTargetKey(live);
  const draft = store.getComposerDraft(live);
  const reserved =
    (draft?.images.length ?? 0) +
    (draft?.files.length ?? 0) +
    countPreparingComposerImages(key) +
    (input.pendingImports.get(key) ?? 0);
  if (reserved >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) return false;

  const file = recordingFile(input.wav);
  const recording: ComposerFileAttachment = {
    type: "file",
    id: randomUUID(),
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
  const { committedIds } = store.addFiles(live, [recording], {
    addition: input.addition,
    appendReference: true,
  });
  if (committedIds.length === 0) return false;
  saveVoiceRecording(file);
  return true;
}
