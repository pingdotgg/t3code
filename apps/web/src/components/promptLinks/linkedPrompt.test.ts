import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { composerTargetKey, DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { clearPendingKeysWhere, hasPendingKeys, usePendingKeys } from "../chat/pendingKeys";

import {
  addPreparingComposerImages,
  countPreparingComposerImages,
} from "../chat/preparingComposerImages";
import { toastManager } from "../ui/toast";
import { shouldRenderThreadScopedToast } from "../ui/toast.logic";
import { placeLinkedPrompt } from "./linkedPrompt";

vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn(() => "toast"), close: vi.fn() } }));
vi.mock("~/lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));

const environmentId = EnvironmentId.make("environment-local");
const threadId = ThreadId.make("thread-1");
const threadRef = scopeThreadRef(environmentId, threadId);
const draftId = DraftId.make("draft-1");
const linked = { text: "linked prompt", hiddenCharacters: 0 };

function preparingImage() {
  const file = new File(["image bytes"], "shot.png", { type: "image/png" });
  return { id: "shot", name: file.name, file, hidden: false };
}

function attachDraft() {
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(environmentId, ProjectId.make("project-1")), draftId, {
      threadId,
    });
}

function seedPendingKey(owner: string) {
  let update!: ReturnType<typeof usePendingKeys>[1];
  renderToStaticMarkup(
    createElement(() => {
      update = usePendingKeys(owner, owner)[1];
      return null;
    }),
  );
  update(() => [{ id: 1, name: "OPENAI_API_KEY", value: "sk-test", text: "sk-test" }]);
}

function expectReplaceDraft() {
  placeLinkedPrompt(threadRef, linked);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "").toBe("");
  const ask = vi.mocked(toastManager.add).mock.calls.at(-1)?.[0];
  expect(ask?.actionProps?.children).toBe("Replace draft");
  expect(shouldRenderThreadScopedToast(ask?.data, threadRef)).toBe(true);
  expect(
    shouldRenderThreadScopedToast(ask?.data, { ...threadRef, threadId: ThreadId.make("other") }),
  ).toBe(false);
  ask?.actionProps?.onClick?.({} as never);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(linked.text);
}

beforeEach(() => {
  vi.clearAllMocks();
  clearPendingKeysWhere(() => true);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

describe("placeLinkedPrompt", () => {
  it("asks before replacing an image the thread's draft is still preparing", () => {
    attachDraft();
    addPreparingComposerImages(draftId, [preparingImage()]);
    expectReplaceDraft();
    expect(countPreparingComposerImages(draftId)).toBe(0);
  });

  it.each(["draft", "thread"] as const)(
    "asks before replacing unsaved pasted API keys keyed by the %s",
    (kind) => {
      if (kind === "draft") attachDraft();
      const owner = kind === "draft" ? draftId : composerTargetKey(threadRef);
      seedPendingKey(owner);
      expectReplaceDraft();
      expect(hasPendingKeys(owner)).toBe(false);
    },
  );
});
