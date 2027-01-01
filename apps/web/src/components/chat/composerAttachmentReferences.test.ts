import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import { attachStoredVoiceRecording } from "./attachStoredVoiceRecording";

afterEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
});

describe("async attachment references", () => {
  it("keeps a delayed voice note and its reference ahead of a file added while it was read", () => {
    const store = useComposerDraftStore.getState();
    const target = DraftId.make("voice-before-file");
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
      attachStoredVoiceRecording({
        target,
        wav: encodeSpeechWav(Float32Array.of(0.5)),
        addition,
        fileStagingLimit: 1024,
        pendingImports: new Map(),
      }),
    ).not.toBeNull();
    const draft = store.getComposerDraft(target)!;
    expect(draft.files.map((entry) => entry.mimeType)).toEqual(["audio/wav", "text/plain"]);
    expect(collectComposerContextReferences(draft.prompt).map((ref) => ref.contextId)).toEqual(
      draft.files.map((entry) => fileContextReference(entry).contextId),
    );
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
