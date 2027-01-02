import type { AttachmentAddition } from "@t3tools/client-runtime/state/attachments";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import {
  composerTargetKey,
  resolveLiveComposerDraftTarget,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { recordingFiles } from "../files/voiceWaveform";
import { countPreparingComposerImages } from "./preparingComposerImages";

/** Attaches a recording to its own draft while no editor shows it; false when it does not fit. */
export function attachStoredVoiceRecording(input: {
  readonly target: ComposerThreadTarget;
  readonly wav: Uint8Array<ArrayBuffer>;
  readonly addition: AttachmentAddition;
  readonly fileStagingLimit: number | null;
  readonly pendingImports: ReadonlyMap<string, number>;
}): boolean {
  const target = resolveLiveComposerDraftTarget(input.target);
  if (target === null) return false;
  if (input.fileStagingLimit === null) return false;
  const files = recordingFiles(input.wav, input.fileStagingLimit);
  const store = useComposerDraftStore.getState();
  const key = composerTargetKey(target);
  const draft = store.getComposerDraft(target);
  const reserved =
    (draft?.images.length ?? 0) +
    (draft?.files.length ?? 0) +
    countPreparingComposerImages(key) +
    (input.pendingImports.get(key) ?? 0);
  if (reserved + files.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) return false;

  const { committedIds } = store.addFiles(
    target,
    files.map((file) => ({
      type: "file",
      id: randomUUID(),
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    })),
    { addition: input.addition, appendReference: true },
  );
  if (committedIds.length === 0) return false;
  files.forEach(saveVoiceRecording);
  return true;
}
