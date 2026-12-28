import {
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { fileContextReference } from "../../lib/composerContextRecords";
import { expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { forgetVoiceRecording, readVoiceRecording } from "../../lib/voiceRecordingStore";
import { attachStoredVoiceRecording } from "./attachStoredVoiceRecording";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";

it("places the recording before a later file in both the stored prompt and the file list", () => {
  const store = useComposerDraftStore.getState();
  const target = DraftId.make("voice-before-file");
  store.setPrompt(target, "Listen first");
  const addition = beginAttachmentAddition();
  const later = beginAttachmentAddition();
  using _cleanup = {
    [Symbol.dispose]() {
      endAttachmentAddition(addition);
      for (const file of store.getComposerDraft(target)?.files ?? [])
        if (file.mimeType === "audio/wav") forgetVoiceRecording(file.name);
      store.clearComposerContent(target);
    },
  };
  const file = new File(["text"], "after.txt", { type: "text/plain" });
  store.addFiles(
    target,
    [
      {
        id: "after",
        type: "file",
        name: file.name,
        sizeBytes: file.size,
        mimeType: file.type,
        file,
      },
    ],
    { addition: later, appendReference: true },
  );
  endAttachmentAddition(later);
  expect(
    attachStoredVoiceRecording({
      target,
      wav: encodeSpeechWav(Float32Array.of(0.5)),
      addition,
      pendingImports: new Map(),
      readFileStagingLimit: () => 1024,
    }),
  ).toBe(true);
  const draft = store.getComposerDraft(target)!;
  expect(draft.files.map((entry) => entry.mimeType)).toEqual(["audio/wav", "text/plain"]);
  expect(collectComposerContextReferences(draft.prompt).map((ref) => ref.contextId)).toEqual(
    draft.files.map((entry) => fileContextReference(entry).contextId),
  );
});

it("keeps the original prompt and recoverable WAV without taking a reserved slot or recreating a discarded draft", async () => {
  const store = useComposerDraftStore.getState();
  const target = DraftId.make("background-voice");
  const wav = encodeSpeechWav(Float32Array.of(0.5, -0.5));
  const addition = beginAttachmentAddition();
  const pendingImports = new Map([[target, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1]]);
  let limit: number | null = wav.length;
  const attach = () =>
    attachStoredVoiceRecording({
      target,
      wav,
      addition,
      readFileStagingLimit: () => limit,
      pendingImports,
    });
  using _cleanup = {
    [Symbol.dispose]() {
      endAttachmentAddition(addition);
      removePreparingComposerImages(target, new Set(["image"]));
      for (const file of store.getComposerDraft(target)?.files ?? [])
        forgetVoiceRecording(file.name);
      store.clearComposerContent(target);
    },
  };
  expect(attach()).toBe(false);
  store.setPrompt(target, "Keep this");
  addPreparingComposerImages(target, [
    { id: "image", name: "photo.jpg", file: new File(["photo"], "photo.jpg"), hidden: false },
  ]);
  expect(attach()).toBe(false);
  pendingImports.clear();
  limit = null;
  expect(attach()).toBe(false);
  limit = wav.length - 1;
  expect(attach()).toBe(false);
  expect(store.getComposerDraft(target)?.files).toHaveLength(0);
  limit = wav.length;
  expect(attach()).toBe(true);
  const draft = store.getComposerDraft(target)!;
  expect(draft.prompt).toContain("Keep this");
  expect(draft.files).toHaveLength(1);
  expect(draft.prompt).toContain(draft.files[0]!.id);
  await vi.waitFor(async () => {
    const restored = await readVoiceRecording(draft.files[0]!);
    expect(new Uint8Array(await restored!.arrayBuffer())).toEqual(wav);
  });
});
