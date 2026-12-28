import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  composerTargetKey,
  DraftId,
  type ComposerImageAttachment,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { ensureInlineContextReferences } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { insertAttachmentReferencesForDraft } from "./composerAttachmentReferences";
import { commitStoredVoiceRecording } from "./attachStoredVoiceRecording";
import { recordingFile } from "../files/voiceWaveform";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";

afterEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
});

describe("async attachment references", () => {
  it.each(["new file", "replacement"])(
    "keeps a delayed voice note and its reference together (%s)",
    (kind) => {
      const store = useComposerDraftStore.getState();
      const target = DraftId.make("voice-before-file");
      const wav = encodeSpeechWav(Float32Array.of(0.5));
      if (kind === "replacement") {
        const recordedAt = 1_800_000_000_000;
        vi.setSystemTime(recordedAt);
        onTestFinished(() => {
          vi.useRealTimers();
        });
        store.addFiles(
          target,
          [
            {
              id: "missing",
              type: "file",
              name: `recording-${recordedAt}.wav`,
              mimeType: "audio/wav",
              sizeBytes: wav.byteLength,
              file: null,
            },
          ],
          { appendReference: true },
        );
      }
      const addition = beginAttachmentAddition();
      onTestFinished(() => endAttachmentAddition(addition));
      const later = beginAttachmentAddition();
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
        commitStoredVoiceRecording(
          {
            target,
            addition,
            pendingImports: new Map(),
            readFileStagingLimit: () => 1024,
          },
          recordingFile(wav),
        ),
      ).toBe(true);
      const draft = store.getComposerDraft(target)!;
      expect(draft.files[0]?.file).toBeInstanceOf(File);
      expect(draft.files.map((entry) => entry.mimeType)).toEqual(["audio/wav", "text/plain"]);
      expect(collectComposerContextReferences(draft.prompt).map((ref) => ref.contextId)).toEqual(
        draft.files.map((entry) => fileContextReference(entry).contextId),
      );
    },
  );

  it("respects pending image and import slots and the current upload limit when a note finishes", () => {
    const store = useComposerDraftStore.getState();
    const target = DraftId.make("background-voice");
    const wav = encodeSpeechWav(Float32Array.of(0.5, -0.5));
    const addition = beginAttachmentAddition();
    onTestFinished(() => endAttachmentAddition(addition));
    const pendingImports = new Map([[target, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1]]);
    let limit: number | null = wav.length;
    const attach = () =>
      commitStoredVoiceRecording(
        {
          target,
          addition,
          readFileStagingLimit: () => limit,
          pendingImports,
        },
        recordingFile(wav),
      );
    expect(attach()).toBe(false);
    store.setPrompt(target, "Keep this");
    addPreparingComposerImages(target, [
      { id: "image", name: "photo.jpg", file: new File(["photo"], "photo.jpg"), hidden: false },
    ]);
    onTestFinished(() => {
      removePreparingComposerImages(target, new Set(["image"]));
    });
    expect(attach()).toBe(false);
    pendingImports.clear();
    limit = null;
    expect(attach()).toBe(false);
    limit = wav.length - 1;
    expect(attach()).toBe(false);
    expect(store.getComposerDraft(target)?.files).toHaveLength(0);
    limit = wav.length;
    expect(attach()).toBe(true);
  });

  it("keeps a deferred image in its original draft after a thread switch", async () => {
    const targetA = scopeThreadRef(EnvironmentId.make("env-A"), ThreadId.make("thread-A"));
    const targetB = scopeThreadRef(EnvironmentId.make("env-A"), ThreadId.make("thread-B"));
    const store = useComposerDraftStore.getState();
    store.setPrompt(targetA, "Draft A original");
    store.setPrompt(targetB, "Draft B original");
    let liveTargetKey = composerTargetKey(targetA);
    const promptRef = { current: "Draft A original" };
    const editor = { text: promptRef.current, caret: 4 };
    const insertReferences = vi.fn(() => {
      const next = ensureInlineContextReferences(promptRef.current, [imageContextReference(image)]);
      store.setPrompt(targetA, next);
      promptRef.current = next;
      editor.text = next;
      editor.caret = next.length;
      return true;
    });
    const image: ComposerImageAttachment = {
      type: "image",
      id: "image-1",
      name: "picture.png",
      mimeType: "image/png",
      sizeBytes: 3,
      file: new File(["png"], "picture.png", { type: "image/png" }),
      previewUrl: "blob:picture",
    };
    let finishCompression!: (image: ComposerImageAttachment) => void;
    const compression = new Promise<ComposerImageAttachment>((resolve) => {
      finishCompression = resolve;
    });
    const pending = compression.then((compressed) => {
      const accepted = store.addImages(targetA, [compressed]);
      expect(accepted).toEqual([image.id]);
      return insertAttachmentReferencesForDraft({
        target: targetA,
        liveAttachmentTargetKey: liveTargetKey,
        references: [imageContextReference(compressed)],
        insertReferences,
      });
    });

    liveTargetKey = composerTargetKey(targetB);
    promptRef.current = "Draft B original";
    editor.text = promptRef.current;
    store.setPrompt(targetA, "Draft A original updated");
    finishCompression(image);
    expect(await pending).toBe(true);

    expect(store.getComposerDraft(targetA)?.prompt).toBe(
      ensureInlineContextReferences("Draft A original updated", [imageContextReference(image)]),
    );
    expect(store.getComposerDraft(targetA)?.images).toEqual([image]);
    expect(store.getComposerDraft(targetB)?.prompt).toBe("Draft B original");
    expect(store.getComposerDraft(targetB)?.images).toEqual([]);
    expect(promptRef.current).toBe("Draft B original");
    expect(editor).toEqual({ text: "Draft B original", caret: 4 });
    expect(insertReferences).not.toHaveBeenCalled();
  });
});
