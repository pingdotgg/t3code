import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  applyShellStreamEvent,
  createEnvironmentSnapshotAtom,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import { makeThreadProjectionFixture } from "./test-fixtures";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  ChatAttachmentId,
  defaultInstanceIdForDriver,
  DEFAULT_MODEL_BY_PROVIDER,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ShellSnapshot,
  type ModelSelection,
  type PreviewAnnotationPayload,
  type ProviderOptionSelection,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";

const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_AGENT_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");

function toSelections(
  options: Record<string, string | boolean | undefined> | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  const result: Array<ProviderOptionSelection> = [];
  if (!options) return result;
  for (const [id, value] of Object.entries(options)) {
    if (typeof value === "string" || typeof value === "boolean") {
      result.push({ id, value });
    }
  }
  return result;
}
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMemoryStorage } from "./lib/storage";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  subscribeComposerDraftModelReconciliation,
  deriveEffectiveComposerModelState,
  checkoutPullRequestUrlToLink,
  clearComposerDraftsEnvironment,
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  markPromotedDraftThreadByRef,
  resolveDraftPromotionNavigationTarget,
  restoreFailedDraftThread,
  subscribeDraftThreadPromotion,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  hydrateImagesFromPersisted,
  partializeComposerDraftStoreState,
  queuedRunEditDraftId,
  useComposerDraftStore,
  DraftId,
} from "./composerDraftStore";
import { waitForDraftHeroTransition } from "./components/chat/draftHeroTransition";
import {
  formatInlineContextReference,
  insertInlineContextReference,
} from "./lib/composerContextReferences";
import {
  buildMessageContext,
  environmentContextRecord,
  environmentContextReference,
  fileContextReference,
  previewAnnotationContextReference,
  responseContextRecord,
  reviewCommentContextReference,
  terminalContextReference,
  threadContextReference,
} from "./lib/composerContextRecords";
import { questionAttachmentDraftId } from "./questionAttachments";
import {
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { formatTerminalContextReference, type TerminalContextDraft } from "./lib/terminalContext";
import { createDeferredStorage } from "./lib/storage";

function makeImage(input: {
  id: string;
  previewUrl: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  lastModified?: number;
}): ComposerImageAttachment {
  const name = input.name ?? "image.png";
  const mimeType = input.mimeType ?? "image/png";
  const sizeBytes = input.sizeBytes ?? 4;
  const lastModified = input.lastModified ?? 1_700_000_000_000;
  const file = new File([new Uint8Array(sizeBytes).fill(1)], name, {
    type: mimeType,
    lastModified,
  });
  return {
    type: "image",
    id: input.id,
    name,
    mimeType,
    sizeBytes: file.size,
    previewUrl: input.previewUrl,
    file,
  };
}

function makeFile(id: string, name = "report.pdf"): ComposerFileAttachment {
  const file = new File(["report"], name, { type: "application/pdf" });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

function makeTerminalContext(input: {
  id: string;
  text?: string;
  terminalId?: string;
  terminalLabel?: string;
  lineStart?: number;
  lineEnd?: number;
}): TerminalContextDraft {
  return {
    id: input.id,
    threadId: ThreadId.make("thread-dedupe"),
    terminalId: input.terminalId ?? "default",
    terminalLabel: input.terminalLabel ?? "Terminal 1",
    lineStart: input.lineStart ?? 4,
    lineEnd: input.lineEnd ?? 5,
    text: input.text ?? "git status\nOn branch main",
    createdAt: "2026-03-13T12:00:00.000Z",
  };
}

function resetComposerDraftStore() {
  useComposerDraftStore.setState({
    rewindingThreadKeys: new Set(),
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    backgroundSubmissionThreadKeys: {},
    promotedDraftRedirects: {},
    stickyModelSelectionByProvider: {},
    stickyOptionsByModelByProvider: {},
    stickyActiveProvider: null,
  });
}

function modelSelection(
  provider: ProviderDriverKind,
  model: string,
  options?: Record<string, string | boolean | undefined>,
): ModelSelection {
  return createModelSelection(defaultInstanceIdForDriver(provider), model, toSelections(options));
}

const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const OTHER_TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-remote");
const LEGACY_TEST_ENVIRONMENT_ID = EnvironmentId.make("__legacy__");

function threadKeyFor(
  threadId: ThreadId,
  environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID,
): string {
  if (environmentId === LEGACY_TEST_ENVIRONMENT_ID) {
    return threadId;
  }
  return scopedThreadKey(scopeThreadRef(environmentId, threadId));
}

function draftFor(threadId: ThreadId, environmentId: EnvironmentId = LEGACY_TEST_ENVIRONMENT_ID) {
  const store = useComposerDraftStore.getState().draftsByThreadKey;
  return store[threadKeyFor(threadId, environmentId)] ?? store[threadId] ?? undefined;
}

function draftByKey(key: string) {
  return useComposerDraftStore.getState().draftsByThreadKey[key] ?? undefined;
}

describe("composerDraftStore addImages", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL;
  let revokeSpy: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    resetComposerDraftStore();
    originalRevokeObjectUrl = URL.revokeObjectURL;
    revokeSpy = vi.fn();
    URL.revokeObjectURL = revokeSpy;
  });

  afterEach(() => {
    URL.revokeObjectURL = originalRevokeObjectUrl;
  });

  it("deduplicates byte-identical images across calls and keeps distinct bytes", () => {
    // Hydrated copies get fresh lastModified values, like a restored stash or draft.
    const persisted = (id: string, fill: number) => ({
      id,
      name: "same.png",
      mimeType: "image/png",
      sizeBytes: 9,
      dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...new Uint8Array(9).fill(fill)))}`,
    });
    const [first, repeat, different] = hydrateImagesFromPersisted([
      persisted("img-a", 1),
      persisted("img-b", 1),
      persisted("img-c", 2),
    ]);
    const store = useComposerDraftStore.getState();

    expect(store.addImage(threadRef, first!)).toBe(true);
    expect(store.addImage(threadRef, { ...repeat!, previewUrl: "blob:b" })).toBe(false);
    expect(store.addImage(threadRef, different!)).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.images.map((image) => image.id)).toEqual(["img-a", "img-c"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:b");
  });

  it("replaces an edited image's bytes in place and drops its stale persisted copy", () => {
    const store = useComposerDraftStore.getState();
    const first = makeImage({ id: "first", previewUrl: "blob:first" });
    const second = makeImage({ id: "second", previewUrl: "blob:second", sizeBytes: 6 });
    store.addImages(threadRef, [first, second]);
    const threadKey = threadKeyFor(threadId, TEST_ENVIRONMENT_ID);
    useComposerDraftStore.setState((state) => ({
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [threadKey]: {
          ...state.draftsByThreadKey[threadKey]!,
          persistedAttachments: [first, second].map(({ id, name, mimeType, sizeBytes }) => ({
            id,
            name,
            mimeType,
            sizeBytes,
            dataUrl: `data:${mimeType};base64,AA==`,
          })),
        },
      },
    }));
    const edited = new File([new Uint8Array(12).fill(3)], "second.png", { type: "image/png" });

    expect(store.replaceImageFile(threadRef, "second", edited)).toBe(true);

    const draft = store.getComposerDraft(threadRef);
    expect(draft?.images.map((image) => image.id)).toEqual(["first", "second"]);
    expect(draft?.images[1]).toMatchObject({ file: edited, sizeBytes: 12 });
    expect(draft?.images[1]?.previewUrl).not.toBe("blob:second");
    expect(draft?.persistedAttachments.map((attachment) => attachment.id)).toEqual(["first"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:second");
    expect(store.replaceImageFile(threadRef, "missing", edited)).toBe(false);
  });

  it("keeps saved photos intact when editing or adding a second photo hits storage quota", async () => {
    const backing = createMemoryStorage();
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        if (value.includes("OVERSIZED")) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const store = draftModule.useComposerDraftStore.getState();
      const originalFile = new File([new Uint8Array(4).fill(1)], "photo.png", {
        type: "image/png",
      });
      const first = {
        ...makeImage({ id: "photo-1", previewUrl: "blob:original", sizeBytes: 4 }),
        file: originalFile,
      };
      const firstPersisted = {
        id: "photo-1",
        name: first.name,
        mimeType: first.mimeType,
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      store.addImages(threadRef, [first]);
      await store.syncPersistedAttachments(threadRef, [firstPersisted]);
      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([firstPersisted]);

      // 1. Failed same-ID edit must keep original live file, previewUrl, and disk bytes intact.
      const editedFile = new File([new Uint8Array(16).fill(2)], "photo.png", {
        type: "image/png",
      });
      const editedPersisted = {
        id: "photo-1",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 16,
        dataUrl: "data:image/png;base64,OVERSIZED_EDIT",
      };
      expect(
        store.replaceImageFile(threadRef, "photo-1", editedFile, {
          persisted: editedPersisted,
          expectedFile: originalFile,
        }),
      ).toBe(false);
      expect(revokeSpy).not.toHaveBeenCalled();
      expect(store.getComposerDraft(threadRef)?.images[0]?.file).toBe(originalFile);
      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([firstPersisted]);

      // 2. Adding an oversized second photo must retain the first photo and warn only about the second.
      const second = makeImage({ id: "photo-2", previewUrl: "blob:second", sizeBytes: 16 });
      const secondPersisted = {
        id: "photo-2",
        name: second.name,
        mimeType: second.mimeType,
        sizeBytes: 16,
        dataUrl: "data:image/png;base64,OVERSIZED_SECOND",
      };
      store.addImages(threadRef, [second]);
      await store.syncPersistedAttachments(threadRef, [firstPersisted, secondPersisted]);

      const afterFailure = store.getComposerDraft(threadRef);
      expect(afterFailure?.persistedAttachments).toEqual([firstPersisted]);
      expect(afterFailure?.nonPersistedImageIds).toEqual(["photo-2"]);

      // Subsequent text save still keeps the first photo saved in storage.
      store.setPrompt(threadRef, "keep my photo");
      await vi.advanceTimersByTimeAsync(300);
      const raw = backing.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      expect(raw).toContain("AQEBAQ==");
      expect(raw).not.toContain("OVERSIZED");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("saves overlapping appendPersistedAttachments calls and moves saved photos safely under tight quota", async () => {
    for (const scenario of ["overlap", "move"] as const) {
      const backing = createMemoryStorage();
      let rejectedDuplicateCopies = 0;
      const quotaStorage = {
        getItem: (key: string) => backing.getItem(key),
        removeItem: (key: string) => backing.removeItem(key),
        setItem: (key: string, value: string) => {
          const copies = value.split("AQEBAQ==").length - 1;
          if (scenario === "move" && copies > 1) {
            rejectedDuplicateCopies += 1;
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          if (scenario === "move" && copies >= 1 && value.includes("OVER_QUOTA_PROMPT")) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          backing.setItem(key, value);
        },
      };
      vi.stubGlobal("localStorage", quotaStorage);
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const draftModule = await import("./composerDraftStore");
        const {
          questionAttachmentDraftId,
          setQuestionAttachmentsAside,
          usePendingUserInputAnswers,
        } = await import("./questionAttachments");
        const { makeThreadRequestsResolvedAnnouncer, userInputDraftKey } =
          await import("@t3tools/client-runtime/state/thread-requests");
        const { RuntimeRequestId } = await import("@t3tools/contracts");
        const store = draftModule.useComposerDraftStore.getState();
        const first = makeImage({ id: "a", name: "a.png", previewUrl: "blob:a" });
        const second = makeImage({
          id: "b",
          name: "b.png",
          previewUrl: "blob:b",
          lastModified: 200,
        });
        const persistedRecord = (image: ReturnType<typeof makeImage>) => ({
          id: image.id,
          name: image.name,
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
          dataUrl: "data:image/png;base64,AQEBAQ==",
        });
        if (scenario === "overlap") {
          store.addImages(threadRef, [first, second]);
          await Promise.all([
            store.appendPersistedAttachments(threadRef, [first], [persistedRecord(first)]),
            store.appendPersistedAttachments(threadRef, [second], [persistedRecord(second)]),
          ]);
        } else {
          const from = questionAttachmentDraftId(
            threadRef.environmentId,
            threadRef.threadId,
            "req-1",
            "q-1",
          );
          store.addImages(from, [first]);
          await store.syncPersistedAttachments(from, [persistedRecord(first)]);
          expect(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toContain("AQEBAQ==");

          // If even a 1-copy move cannot be persisted, roll back and keep the saved source copy.
          store.setPrompt(threadRef, "OVER_QUOTA_PROMPT");
          expect(setQuestionAttachmentsAside(from, threadRef, threadRef)).toBe("storage");
          await vi.advanceTimersByTimeAsync(1000);
          expect(store.getComposerDraft(from)?.images.map((item) => item.id)).toEqual(["a"]);
          expect(store.getComposerDraft(from)?.persistedAttachments.map((item) => item.id)).toEqual(
            ["a"],
          );
          expect(store.getComposerDraft(threadRef)?.images ?? []).toEqual([]);
          expect(store.getComposerDraft(threadRef)?.nonPersistedImageIds ?? []).toEqual([]);
          const afterRollback = JSON.parse(
            (await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "{}",
          );
          expect(afterRollback.state?.draftsByThreadKey?.[from]?.attachments).toEqual([
            persistedRecord(first),
          ]);
          expect(
            afterRollback.state?.draftsByThreadKey?.[draftModule.composerTargetKey(threadRef)]
              ?.attachments ?? [],
          ).toEqual([]);

          // Once destination fits within the 1-copy quota, moving writes one copy atomically.
          store.setPrompt(threadRef, "");
          expect(setQuestionAttachmentsAside(from, threadRef, threadRef)).toEqual(["a"]);
          expect(store.getComposerDraft(from)).toBeNull();

          // Cancelled question returns persist the photo before adding unsent text over quota.
          store.clearComposerContent(threadRef);
          const cancelledReq = RuntimeRequestId.make("req-cancelled");
          const cancelledDraft = questionAttachmentDraftId(
            threadRef.environmentId,
            threadRef.threadId,
            cancelledReq,
            "q-1",
          );
          store.addImages(cancelledDraft, [first]);
          await store.syncPersistedAttachments(cancelledDraft, [persistedRecord(first)]);
          usePendingUserInputAnswers.setState({
            [userInputDraftKey(threadRef.environmentId, threadRef.threadId, cancelledReq)]: {
              "q-1": { customAnswer: "OVER_QUOTA_PROMPT" },
            },
          });
          makeThreadRequestsResolvedAnnouncer(
            threadRef.environmentId,
            threadRef.threadId,
          )([{ id: cancelledReq, status: "cancelled" }]);
          expect(store.getComposerDraft(cancelledDraft)).toBeNull();
          expect(store.getComposerDraft(threadRef)?.prompt).toBe("OVER_QUOTA_PROMPT");
        }
        await vi.advanceTimersByTimeAsync(1000);
        const raw = (await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "";
        const draft = store.getComposerDraft(threadRef);
        if (scenario === "move") {
          expect(rejectedDuplicateCopies).toBe(0);
        }
        expect(draft?.persistedAttachments.map((item) => item.id)).toEqual(
          scenario === "overlap" ? ["a", "b"] : ["a"],
        );
        expect(raw.split("AQEBAQ==").length - 1).toBe(scenario === "overlap" ? 2 : 1);
        const storedDrafts = JSON.parse(raw).state?.draftsByThreadKey ?? {};
        expect(
          storedDrafts[draftModule.composerTargetKey(threadRef)]?.attachments.map(
            (item: { id: string }) => item.id,
          ),
        ).toEqual(scenario === "overlap" ? ["a", "b"] : ["a"]);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("transfers a cancelled question photo and file in one write near quota and preserves saved copies on failure", async () => {
    const backing = createMemoryStorage();
    let maxChars = Number.POSITIVE_INFINITY;
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        if (value.length > maxChars) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId } = await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const store = draftModule.useComposerDraftStore.getState();
      const threadKey = draftModule.composerTargetKey(threadRef);
      const payload = "A".repeat(4_000);
      const savedPhoto = {
        id: "photo-near-quota",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 3_000,
        dataUrl: `data:image/png;base64,${payload}`,
      };
      const photo = makeImage({ id: savedPhoto.id, previewUrl: "blob:photo-near-quota" });

      // 1. Tight quota where the original question draft (photo + file) and final single-key
      // thread draft fit, but an intermediate dual-key write would exceed quota.
      const req1 = RuntimeRequestId.make("req-tight-cancel");
      const q1 = questionAttachmentDraftId(threadRef.environmentId, threadRef.threadId, req1, "q1");
      store.addImages(q1, [photo]);
      store.addFiles(q1, [makeFile("file-near-quota")]);
      await store.syncPersistedAttachments(q1, [savedPhoto]);
      await vi.advanceTimersByTimeAsync(1000);
      const originalRaw = (await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "";
      maxChars = originalRaw.length + 5;

      makeThreadRequestsResolvedAnnouncer(
        threadRef.environmentId,
        threadRef.threadId,
      )([{ id: req1, status: "cancelled" }]);
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(q1)).toBeNull();
      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([savedPhoto]);
      expect(store.getComposerDraft(threadRef)?.files.map((file) => file.id)).toEqual([
        "file-near-quota",
      ]);
      const storedAfterCancel = JSON.parse(
        (await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "{}",
      );
      expect(storedAfterCancel.state?.draftsByThreadKey?.[q1]).toBeUndefined();
      expect(storedAfterCancel.state?.draftsByThreadKey?.[threadKey]?.attachments).toEqual([
        savedPhoto,
      ]);
      expect(
        storedAfterCancel.state?.draftsByThreadKey?.[threadKey]?.files.map(
          (file: { id: string }) => file.id,
        ),
      ).toEqual(["file-near-quota"]);

      // 2. When even the combined transfer write exceeds quota, keep the saved backup intact
      // across immediate pruning, subsequent pruning passes, and debounced flushes.
      maxChars = Number.POSITIVE_INFINITY;
      store.clearComposerContent(threadRef);
      const req2 = RuntimeRequestId.make("req-over-quota-cancel");
      const q2 = questionAttachmentDraftId(threadRef.environmentId, threadRef.threadId, req2, "q2");
      store.addImages(q2, [photo]);
      store.addFiles(q2, [makeFile("file-over-quota")]);
      await store.syncPersistedAttachments(q2, [savedPhoto]);
      await vi.advanceTimersByTimeAsync(1000);
      store.setPrompt(threadRef, "X".repeat(200));
      maxChars = ((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").length;

      const reqB = RuntimeRequestId.make("req-pending-file");
      const qB = questionAttachmentDraftId(threadRef.environmentId, threadRef.threadId, reqB, "q1");
      const announce = makeThreadRequestsResolvedAnnouncer(
        threadRef.environmentId,
        threadRef.threadId,
      );
      announce([
        { id: req2, status: "cancelled" },
        { id: reqB, status: "pending" },
      ]);
      // A second request that started pending, attached a file, and later cancels must not drop
      // request 2's retained photo backup on transfer or subsequent flush.
      store.addFiles(qB, [makeFile("file-from-second-cancel", "second-report.pdf")]);
      announce([
        { id: req2, status: "cancelled" },
        { id: reqB, status: "cancelled" },
      ]);
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(qB)).toBeNull();
      expect(store.getComposerDraft(threadRef)?.files.map((file) => file.id)).toEqual([
        "file-over-quota",
        "file-from-second-cancel",
      ]);
      expect(store.getComposerDraft(threadRef)?.nonPersistedImageIds).toEqual([savedPhoto.id]);
      expect(store.getComposerDraft(q2)?.persistedAttachments).toEqual([savedPhoto]);
      expect((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").toContain(payload);

      // Once space is freed, syncing the thread reclaims the saved copy in one write and drops the backup.
      store.setPrompt(threadRef, "");
      store.removeFile(threadRef, "file-from-second-cancel");
      await store.syncPersistedAttachments(threadRef, [savedPhoto]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.getComposerDraft(q2)).toBeNull();
      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([savedPhoto]);
      expect(store.getComposerDraft(threadRef)?.nonPersistedImageIds).toEqual([]);
      const recovered = JSON.parse((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "{}");
      expect(recovered.state?.draftsByThreadKey?.[q2]).toBeUndefined();
      expect(recovered.state?.draftsByThreadKey?.[threadKey]?.attachments).toEqual([savedPhoto]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("keeps duplicate source photos and preview URLs intact when moving attachments hits storage quota", async () => {
    const backing = createMemoryStorage();
    const release = vi.fn();
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        if (value.includes("OVER_QUOTA_DEST") && value.includes("UNIQUE_BYTES")) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.useFakeTimers();
    vi.resetModules();
    vi.doMock("./lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: release }));
    try {
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId, setQuestionAttachmentsAside } =
        await import("./questionAttachments");
      const store = draftModule.useComposerDraftStore.getState();
      const dupPersisted = {
        id: "dup-thread",
        name: "dup.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      const [threadDup, questionDupRaw] = draftModule.hydrateImagesFromPersisted([
        dupPersisted,
        { ...dupPersisted, id: "dup-question" },
      ]);
      const questionDup = { ...questionDupRaw!, previewUrl: "blob:dup-question" };
      const uniquePhoto = makeImage({
        id: "unique-question",
        name: "unique.png",
        previewUrl: "blob:unique-question",
        sizeBytes: 8,
      });
      const uniquePersisted = {
        id: uniquePhoto.id,
        name: uniquePhoto.name,
        mimeType: uniquePhoto.mimeType,
        sizeBytes: uniquePhoto.sizeBytes,
        dataUrl: "data:image/png;base64,UNIQUE_BYTES",
      };
      const from = questionAttachmentDraftId(
        threadRef.environmentId,
        threadRef.threadId,
        "req-dup-fail",
        "q1",
      );
      store.addImages(threadRef, [threadDup!]);
      store.addImages(from, [questionDup, uniquePhoto]);
      await store.syncPersistedAttachments(from, [
        { ...dupPersisted, id: questionDup.id },
        uniquePersisted,
      ]);
      expect(store.getComposerDraft(from)?.persistedAttachments.map((item) => item.id)).toEqual([
        "dup-question",
        "unique-question",
      ]);
      store.setPrompt(threadRef, "OVER_QUOTA_DEST");

      expect(setQuestionAttachmentsAside(from, threadRef, threadRef)).toBe("storage");
      expect(revokeSpy).not.toHaveBeenCalledWith("blob:dup-question");
      expect(release).not.toHaveBeenCalled();
      expect(store.getComposerDraft(from)?.images.map((image) => image.id)).toEqual([
        "dup-question",
        "unique-question",
      ]);
      expect(store.getComposerDraft(from)?.persistedAttachments.map((item) => item.id)).toEqual([
        "dup-question",
        "unique-question",
      ]);
      expect(store.getComposerDraft(threadRef)?.images.map((image) => image.id)).toEqual([
        "dup-thread",
      ]);
    } finally {
      vi.doUnmock("./lib/attachmentUploadQueue");
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("clears retained cancelled-question backups on removeImage and clearComposerContent so reload never restores them", async () => {
    for (const action of ["removeImage", "clearComposerContent"] as const) {
      const backing = createMemoryStorage();
      let maxChars = Number.POSITIVE_INFINITY;
      const quotaStorage = {
        getItem: (key: string) => backing.getItem(key),
        removeItem: (key: string) => backing.removeItem(key),
        setItem: (key: string, value: string) => {
          if (value.length > maxChars) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          backing.setItem(key, value);
        },
      };
      vi.stubGlobal("localStorage", quotaStorage);
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const draftModule = await import("./composerDraftStore");
        const { questionAttachmentDraftId } = await import("./questionAttachments");
        const { makeThreadRequestsResolvedAnnouncer } =
          await import("@t3tools/client-runtime/state/thread-requests");
        const { RuntimeRequestId } = await import("@t3tools/contracts");
        const store = draftModule.useComposerDraftStore.getState();
        const payload = "B".repeat(4_000);
        const savedPhoto = {
          id: `photo-backup-${action}`,
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: 3_000,
          dataUrl: `data:image/png;base64,${payload}`,
        };
        const req = RuntimeRequestId.make(`req-backup-${action}`);
        const qKey = questionAttachmentDraftId(
          threadRef.environmentId,
          threadRef.threadId,
          req,
          "q1",
        );
        store.addImages(qKey, [makeImage({ id: savedPhoto.id, previewUrl: "blob:backup-photo" })]);
        await store.syncPersistedAttachments(qKey, [savedPhoto]);
        await vi.advanceTimersByTimeAsync(1000);
        maxChars = ((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").length;
        store.setPrompt(threadRef, "X".repeat(200));

        makeThreadRequestsResolvedAnnouncer(
          threadRef.environmentId,
          threadRef.threadId,
        )([{ id: req, status: "cancelled" }]);
        expect(store.getComposerDraft(qKey)?.persistedAttachments).toEqual([savedPhoto]);
        expect(store.getComposerDraft(threadRef)?.nonPersistedImageIds).toEqual([savedPhoto.id]);

        if (action === "removeImage") {
          store.removeImage(threadRef, savedPhoto.id);
        } else {
          store.clearComposerContent(threadRef);
        }
        expect(store.getComposerDraft(qKey)).toBeNull();
        await vi.advanceTimersByTimeAsync(1000);
        expect((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").not.toContain(payload);

        // Simulate reload and first authoritative projection announcing the cancelled request.
        vi.resetModules();
        const reloadedDraftModule = await import("./composerDraftStore");
        await import("./questionAttachments");
        const { makeThreadRequestsResolvedAnnouncer: reloadedAnnouncer } =
          await import("@t3tools/client-runtime/state/thread-requests");
        const reloadedStore = reloadedDraftModule.useComposerDraftStore.getState();
        reloadedAnnouncer(
          threadRef.environmentId,
          threadRef.threadId,
        )([{ id: req, status: "cancelled" }]);

        expect(reloadedStore.getComposerDraft(qKey)).toBeNull();
        expect(reloadedStore.getComposerDraft(threadRef)?.images ?? []).toEqual([]);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("transfers saved bytes to an unsaved destination duplicate or preserves the source on quota failure", async () => {
    const backing = createMemoryStorage();
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        const copies = value.split("AQEBAQ==").length - 1;
        if (copies > 1 || (copies >= 1 && value.includes("OVER_QUOTA_DUP"))) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId, setQuestionAttachmentsAside } =
        await import("./questionAttachments");
      const store = draftModule.useComposerDraftStore.getState();
      const threadKey = draftModule.composerTargetKey(threadRef);
      const dupPersisted = {
        id: "dup-thread",
        name: "dup.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      const [threadDup, questionDupRaw] = draftModule.hydrateImagesFromPersisted([
        dupPersisted,
        { ...dupPersisted, id: "dup-question" },
      ]);
      const questionDup = { ...questionDupRaw!, previewUrl: "blob:dup-question-only" };
      const from = questionAttachmentDraftId(
        threadRef.environmentId,
        threadRef.threadId,
        "req-dup-transfer",
        "q1",
      );
      store.addImages(threadRef, [threadDup!]);
      store.addImages(from, [questionDup]);
      await store.syncPersistedAttachments(from, [{ ...dupPersisted, id: questionDup.id }]);
      store.setPrompt(threadRef, "OVER_QUOTA_DUP");

      // Quota failure must keep the only saved copy on the source draft.
      expect(setQuestionAttachmentsAside(from, threadRef, threadRef)).toBe("storage");
      expect(revokeSpy).not.toHaveBeenCalledWith("blob:dup-question-only");
      expect(store.getComposerDraft(from)?.persistedAttachments.map((item) => item.id)).toEqual([
        "dup-question",
      ]);
      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([]);

      // Once quota permits a single copy, bytes transfer to the surviving thread image id.
      store.setPrompt(threadRef, "");
      expect(setQuestionAttachmentsAside(from, threadRef, threadRef)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(from)).toBeNull();
      expect(store.getComposerDraft(threadRef)?.images.map((image) => image.id)).toEqual([
        "dup-thread",
      ]);
      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([dupPersisted]);
      expect(store.getComposerDraft(threadRef)?.nonPersistedImageIds).toEqual([]);
      const raw = (await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "";
      expect(raw.split("AQEBAQ==").length - 1).toBe(1);
      const stored = JSON.parse(raw);
      expect(stored.state?.draftsByThreadKey?.[from]).toBeUndefined();
      expect(stored.state?.draftsByThreadKey?.[threadKey]?.attachments).toEqual([dupPersisted]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("treats a throwing verification readback as unverified storage failure without substituting proposed bytes", async () => {
    const backing = createMemoryStorage();
    let armReadFailureOnNextSet = false;
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads) {
          throw new DOMException("Read failed", "SecurityError");
        }
        return backing.getItem(key);
      },
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        backing.setItem(key, value);
        if (armReadFailureOnNextSet) {
          armReadFailureOnNextSet = false;
          failReads = true;
        }
      },
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId, setQuestionAttachmentsAside } =
        await import("./questionAttachments");
      const store = draftModule.useComposerDraftStore.getState();
      const photo = makeImage({ id: "verified-write-photo", previewUrl: "blob:verified-write" });
      const savedPhoto = {
        id: photo.id,
        name: photo.name,
        mimeType: photo.mimeType,
        sizeBytes: photo.sizeBytes,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      const from = questionAttachmentDraftId(
        threadRef.environmentId,
        threadRef.threadId,
        "req-readback-throw",
        "q1",
      );
      store.addImages(from, [photo]);

      // 1. syncPersistedAttachments must return "storage" (never "ok") and mark the image unsaved when readback throws.
      armReadFailureOnNextSet = true;
      expect(await store.syncPersistedAttachments(from, [savedPhoto])).toBe("storage");
      expect(failReads).toBe(true);
      expect(store.getComposerDraft(from)?.nonPersistedImageIds).toContain(photo.id);
      expect(store.getComposerDraft(from)?.persistedAttachments).toEqual([]);

      // 2. Once reads recover, sync verifies cleanly; if transfer readback throws, transfer reports "storage" rather than fabricating success.
      failReads = false;
      expect(await store.syncPersistedAttachments(from, [savedPhoto])).toBe("ok");
      await vi.advanceTimersByTimeAsync(1000);

      armReadFailureOnNextSet = true;
      expect(setQuestionAttachmentsAside(from, threadRef, threadRef)).toBe("storage");
      expect(failReads).toBe(true);
      expect(store.getComposerDraft(from)?.images.map((image) => image.id)).toEqual([photo.id]);
      expect(store.getComposerDraft(threadRef)).toBeNull();
    } finally {
      failReads = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("persists and verifies a deduplicated photo when another tab removed the cached destination copy", async () => {
    const sharedStorage = createMemoryStorage();
    let rejectDestWrite = false;
    const quotaStorage = {
      getItem: (key: string) => sharedStorage.getItem(key),
      removeItem: (key: string) => sharedStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        if (rejectDestWrite && value.includes("dup-dest")) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        sharedStorage.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("stale-dest-dedup"));
      const destPersisted = {
        id: "dup-dest",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      const seedTab = await import("./composerDraftStore");
      const [seedDest] = seedTab.hydrateImagesFromPersisted([destPersisted]);
      seedTab.useComposerDraftStore.getState().addImages(targetRef, [seedDest!]);
      await seedTab.useComposerDraftStore
        .getState()
        .syncPersistedAttachments(targetRef, [destPersisted]);
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      vi.resetModules();
      const tabB = await import("./composerDraftStore");
      const { questionAttachmentDraftId, setQuestionAttachmentsAside } =
        await import("./questionAttachments");

      // Tab A removes the thread photo while Tab B keeps its stale cached destination record.
      tabA.useComposerDraftStore.getState().removeImage(targetRef, destPersisted.id);
      await vi.advanceTimersByTimeAsync(1000);

      const storeB = tabB.useComposerDraftStore.getState();
      const from = questionAttachmentDraftId(
        targetRef.environmentId,
        targetRef.threadId,
        "req-stale-dedup",
        "q1",
      );
      const [questionDupRaw] = tabB.hydrateImagesFromPersisted([
        { ...destPersisted, id: "dup-question" },
      ]);
      const questionDup = { ...questionDupRaw!, previewUrl: "blob:dup-question-stale" };
      storeB.addImages(from, [questionDup]);
      await storeB.syncPersistedAttachments(from, [{ ...destPersisted, id: questionDup.id }]);

      // If persisting the surviving destination copy fails, keep the source copy intact.
      rejectDestWrite = true;
      expect(setQuestionAttachmentsAside(from, targetRef, targetRef)).toBe("storage");
      expect(storeB.getComposerDraft(from)?.persistedAttachments.map((item) => item.id)).toEqual([
        "dup-question",
      ]);

      // Once storage accepts the write, the surviving destination record is persisted and verified.
      rejectDestWrite = false;
      expect(setQuestionAttachmentsAside(from, targetRef, targetRef)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);

      const saved = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(saved.state?.draftsByThreadKey?.[from]).toBeUndefined();
      expect(saved.state?.draftsByThreadKey?.[scopedThreadKey(targetRef)]?.attachments).toEqual([
        destPersisted,
      ]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("preserves already-saved live images when a partial syncPersistedAttachments omits them", async () => {
    const backing = createMemoryStorage();
    let maxPhotos = 1;
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        const count =
          (value.includes("PHOTO_A_BYTES") ? 1 : 0) + (value.includes("PHOTO_B_BYTES") ? 1 : 0);
        if (count > maxPhotos) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const store = draftModule.useComposerDraftStore.getState();
      const photoA = makeImage({ id: "photo-a", name: "a.png", previewUrl: "blob:a" });
      const photoB = makeImage({
        id: "photo-b",
        name: "b.png",
        previewUrl: "blob:b",
        lastModified: 200,
      });
      const persistedA = {
        id: photoA.id,
        name: photoA.name,
        mimeType: photoA.mimeType,
        sizeBytes: photoA.sizeBytes,
        dataUrl: "data:image/png;base64,PHOTO_A_BYTES",
      };
      const persistedB = {
        id: photoB.id,
        name: photoB.name,
        mimeType: photoB.mimeType,
        sizeBytes: photoB.sizeBytes,
        dataUrl: "data:image/png;base64,PHOTO_B_BYTES",
      };
      store.addImages(threadRef, [photoA, photoB]);
      await store.appendPersistedAttachments(threadRef, [photoA], [persistedA]);
      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([persistedA]);

      // A partial sync omitting live image A must merge with saved A instead of overwriting disk with [B].
      await store.syncPersistedAttachments(threadRef, [persistedB]);
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([persistedA]);
      expect(store.getComposerDraft(threadRef)?.nonPersistedImageIds).toEqual([photoB.id]);
      const underQuota = backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
      expect(underQuota).toContain("PHOTO_A_BYTES");
      expect(underQuota).not.toContain("PHOTO_B_BYTES");

      // Once quota accommodates both photos, syncing B persists both A and B together.
      maxPhotos = 2;
      await store.syncPersistedAttachments(threadRef, [persistedB]);
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(threadRef)?.persistedAttachments).toEqual([
        persistedA,
        persistedB,
      ]);
      expect(store.getComposerDraft(threadRef)?.nonPersistedImageIds).toEqual([]);
      const bothSaved = backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
      expect(bothSaved).toContain("PHOTO_A_BYTES");
      expect(bothSaved).toContain("PHOTO_B_BYTES");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("prunes retained cancelled-question backups when removePreviewAnnotation removes an annotation screenshot", async () => {
    const backing = createMemoryStorage();
    let maxChars = Number.POSITIVE_INFINITY;
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        if (value.length > maxChars) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId } = await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const store = draftModule.useComposerDraftStore.getState();
      const annotationId = "ann-screenshot";
      const annPayload = "C".repeat(3_000);
      const keepPayload = "D".repeat(3_000);
      const savedAnn = {
        id: annotationId,
        name: "annotation.png",
        mimeType: "image/png",
        sizeBytes: 2_000,
        dataUrl: `data:image/png;base64,${annPayload}`,
      };
      const savedKeep = {
        id: "keep-photo",
        name: "keep.png",
        mimeType: "image/png",
        sizeBytes: 2_000,
        dataUrl: `data:image/png;base64,${keepPayload}`,
      };
      const req = RuntimeRequestId.make("req-ann-backup");
      const qKey = questionAttachmentDraftId(
        threadRef.environmentId,
        threadRef.threadId,
        req,
        "q1",
      );
      store.addImages(qKey, [
        makeImage({ id: savedAnn.id, name: "annotation.png", previewUrl: "blob:ann" }),
        makeImage({
          id: savedKeep.id,
          name: "keep.png",
          previewUrl: "blob:keep",
          lastModified: 200,
        }),
      ]);
      await store.syncPersistedAttachments(qKey, [savedAnn, savedKeep]);
      await vi.advanceTimersByTimeAsync(1000);

      maxChars = ((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").length;
      store.setPrompt(threadRef, "X".repeat(200));
      store.addPreviewAnnotation(
        threadRef,
        {
          id: annotationId,
          pageUrl: "http://localhost:3000",
          pageTitle: "Preview",
          comment: "Inspect this area",
          elements: [],
          regions: [],
          strokes: [],
          styleChanges: [],
          screenshot: null,
          createdAt: "2026-09-06T10:00:00.000Z",
        },
        { appendReference: false },
      );

      makeThreadRequestsResolvedAnnouncer(
        threadRef.environmentId,
        threadRef.threadId,
      )([{ id: req, status: "cancelled" }]);
      expect(store.getComposerDraft(qKey)?.persistedAttachments.map((item) => item.id)).toEqual([
        annotationId,
        savedKeep.id,
      ]);

      // Remove the annotation while keeping the other photo, then free storage, sync, and reload.
      store.removePreviewAnnotation(threadRef, annotationId);
      expect(revokeSpy).toHaveBeenCalledWith("blob:ann");
      expect(store.getComposerDraft(qKey)?.persistedAttachments.map((item) => item.id)).toEqual([
        savedKeep.id,
      ]);

      maxChars = Number.POSITIVE_INFINITY;
      store.setPrompt(threadRef, "");
      await store.syncPersistedAttachments(threadRef, [savedKeep]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.getComposerDraft(qKey)).toBeNull();
      expect((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").not.toContain(annPayload);

      vi.resetModules();
      const reloadedModule = await import("./composerDraftStore");
      await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer: reloadedAnnouncer } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const reloadedStore = reloadedModule.useComposerDraftStore.getState();
      reloadedAnnouncer(
        threadRef.environmentId,
        threadRef.threadId,
      )([{ id: req, status: "cancelled" }]);

      expect(reloadedStore.getComposerDraft(qKey)).toBeNull();
      expect(reloadedStore.getComposerDraft(threadRef)?.images.map((item) => item.id)).toEqual([
        savedKeep.id,
      ]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("preserves attachments on concurrent prompt writes and restores source on disk if readback verification fails", async () => {
    for (const mode of ["prompt-merge", "external-overwrite"] as const) {
      const backing = createMemoryStorage();
      let interceptNextTransferWrite = false;
      let onIntercept: (() => void) | null = null;
      const racingStorage = {
        getItem: (key: string) => backing.getItem(key),
        removeItem: (key: string) => backing.removeItem(key),
        setItem: (key: string, value: string) => {
          backing.setItem(key, value);
          if (interceptNextTransferWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
            interceptNextTransferWrite = false;
            onIntercept?.();
          }
        },
      };
      vi.stubGlobal("localStorage", racingStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`race-${mode}`));
        const targetKey = scopedThreadKey(targetRef);
        const tabA = await import("./composerDraftStore");
        const { questionAttachmentDraftId, setQuestionAttachmentsAside } =
          await import("./questionAttachments");
        vi.resetModules();
        const tabB = await import("./composerDraftStore");

        const storeA = tabA.useComposerDraftStore.getState();
        const photo = makeImage({ id: `race-photo-${mode}`, previewUrl: `blob:race-${mode}` });
        const savedPhoto = {
          id: photo.id,
          name: photo.name,
          mimeType: photo.mimeType,
          sizeBytes: photo.sizeBytes,
          dataUrl: "data:image/png;base64,AQEBAQ==",
        };
        const from = questionAttachmentDraftId(
          targetRef.environmentId,
          targetRef.threadId,
          `req-race-${mode}`,
          "q1",
        );
        storeA.addImages(from, [photo]);
        await storeA.syncPersistedAttachments(from, [savedPhoto]);
        await vi.advanceTimersByTimeAsync(1000);

        if (mode === "prompt-merge") {
          // Tab B writes a prompt-only save right between Tab A's transfer write and readback.
          onIntercept = () => {
            tabB.useComposerDraftStore.getState().setPrompt(targetRef, "concurrent prompt");
            vi.advanceTimersByTime(300);
          };
          interceptNextTransferWrite = true;

          expect(setQuestionAttachmentsAside(from, targetRef, targetRef)).toEqual([photo.id]);
          const stored = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
          expect(stored.state?.draftsByThreadKey?.[from]).toBeUndefined();
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe("concurrent prompt");
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([savedPhoto]);
        } else {
          // An external write drops the destination photo between transfer write and readback.
          onIntercept = () => {
            const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
            current.state.draftsByThreadKey[targetKey] = {
              prompt: "external overwrite",
              attachments: [],
            };
            backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
          };
          interceptNextTransferWrite = true;

          expect(setQuestionAttachmentsAside(from, targetRef, targetRef)).toBe("storage");
          expect(storeA.getComposerDraft(from)?.persistedAttachments).toEqual([savedPhoto]);
          const stored = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
          expect(stored.state?.draftsByThreadKey?.[from]?.attachments).toEqual([savedPhoto]);
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe("external overwrite");
        }
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("rejects undo/move at capacity without dropping saved photos and retains overflow on cancellation", async () => {
    const backing = createMemoryStorage();
    const release = vi.fn();
    vi.stubGlobal("localStorage", backing);
    vi.useFakeTimers();
    vi.resetModules();
    vi.doMock("./lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: release }));
    try {
      const draftModule = await import("./composerDraftStore");
      const { moveDraftAttachments, questionAttachmentDraftId } =
        await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const store = draftModule.useComposerDraftStore.getState();
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("capacity-overflow"));
      const fullImages = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) =>
        makeImage({
          id: `full-${index}`,
          name: `full-${index}.png`,
          previewUrl: `blob:full-${index}`,
          lastModified: 1_000 + index,
        }),
      );
      store.addImages(targetRef, fullImages);

      const overflowPhoto = makeImage({
        id: "overflow-photo",
        name: "overflow.png",
        previewUrl: "blob:overflow-photo",
        sizeBytes: 12,
        lastModified: 99_999,
      });
      const overflowFile = makeFile("overflow-file", "overflow.pdf");
      const overflowSaved = {
        id: overflowPhoto.id,
        name: overflowPhoto.name,
        mimeType: overflowPhoto.mimeType,
        sizeBytes: overflowPhoto.sizeBytes,
        dataUrl: "data:image/png;base64,T1ZFUkZMT1c=",
      };
      const req = RuntimeRequestId.make("req-capacity-overflow");
      const qKey = questionAttachmentDraftId(
        targetRef.environmentId,
        targetRef.threadId,
        req,
        "q1",
      );
      store.addImages(qKey, [overflowPhoto]);
      store.addFiles(qKey, [overflowFile]);
      await store.syncPersistedAttachments(qKey, [overflowSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      // Direct move/undo must reject cleanly with "limit" and leave the source untouched.
      expect(moveDraftAttachments(qKey, targetRef)).toBe("limit");
      expect(revokeSpy).not.toHaveBeenCalledWith("blob:overflow-photo");
      expect(release).not.toHaveBeenCalled();
      expect(store.getComposerDraft(qKey)?.images.map((item) => item.id)).toEqual([
        overflowPhoto.id,
      ]);
      expect(store.getComposerDraft(qKey)?.files.map((item) => item.id)).toEqual([overflowFile.id]);
      expect(store.getComposerDraft(qKey)?.persistedAttachments).toEqual([overflowSaved]);

      // Cancellation must retain capacity-rejected overflow instead of deleting or pruning it.
      const announce = makeThreadRequestsResolvedAnnouncer(
        targetRef.environmentId,
        targetRef.threadId,
      );
      announce([{ id: req, status: "cancelled" }]);
      await vi.advanceTimersByTimeAsync(1000);

      expect(revokeSpy).not.toHaveBeenCalledWith("blob:overflow-photo");
      expect(release).not.toHaveBeenCalled();
      expect(store.getComposerDraft(qKey)?.images.map((item) => item.id)).toEqual([
        overflowPhoto.id,
      ]);
      expect(store.getComposerDraft(qKey)?.files.map((item) => item.id)).toEqual([overflowFile.id]);
      expect(store.getComposerDraft(qKey)?.persistedAttachments).toEqual([overflowSaved]);
      const storedWhileFull = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(storedWhileFull.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([
        overflowSaved,
      ]);

      // Freeing destination slots allows the retained overflow to recover into the thread draft.
      store.removeImage(targetRef, "full-0");
      store.removeImage(targetRef, "full-1");
      announce([
        { id: req, status: "cancelled" },
        { id: RuntimeRequestId.make("req-followup"), status: "pending" },
      ]);
      announce([
        { id: req, status: "cancelled" },
        { id: RuntimeRequestId.make("req-followup"), status: "resolved" },
      ]);
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(qKey)).toBeNull();
      expect(
        store.getComposerDraft(targetRef)?.images.some((item) => item.id === overflowPhoto.id),
      ).toBe(true);
      expect(
        store.getComposerDraft(targetRef)?.files.some((item) => item.id === overflowFile.id),
      ).toBe(true);
      expect(store.getComposerDraft(targetRef)?.persistedAttachments).toEqual([overflowSaved]);
    } finally {
      vi.doUnmock("./lib/attachmentUploadQueue");
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("never lets a stale tab overwrite a newer saved photo during cancellation transfer", async () => {
    for (const mode of ["source-edit", "cancel-and-edit"] as const) {
      const sharedStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const { RuntimeRequestId } = await import("@t3tools/contracts");
        const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`stale-tab-${mode}`));
        const targetKey = scopedThreadKey(targetRef);
        const req = RuntimeRequestId.make(`req-stale-${mode}`);
        const originalSaved = {
          id: "shared-photo",
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: 4,
          dataUrl: "data:image/png;base64,T0xEX1ZFUg==",
        };
        const newerSaved = {
          id: "shared-photo",
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: 4,
          dataUrl: "data:image/png;base64,TkVXX1ZFUg==",
        };
        const seedModule = await import("./composerDraftStore");
        const { questionAttachmentDraftId: seedQuestionKey } =
          await import("./questionAttachments");
        const qKey = seedQuestionKey(targetRef.environmentId, targetRef.threadId, req, "q1");
        const [seedImg] = seedModule.hydrateImagesFromPersisted([originalSaved]);
        seedModule.useComposerDraftStore.getState().addImages(qKey, [seedImg!]);
        await seedModule.useComposerDraftStore
          .getState()
          .syncPersistedAttachments(qKey, [originalSaved]);
        await vi.advanceTimersByTimeAsync(1000);

        vi.resetModules();
        const tabA = await import("./composerDraftStore");
        await import("./questionAttachments");
        const { makeThreadRequestsResolvedAnnouncer: announceA } =
          await import("@t3tools/client-runtime/state/thread-requests");

        vi.resetModules();
        const tabB = await import("./composerDraftStore");
        await import("./questionAttachments");
        const { makeThreadRequestsResolvedAnnouncer: announceB } =
          await import("@t3tools/client-runtime/state/thread-requests");

        const storeA = tabA.useComposerDraftStore.getState();
        const editedFile = new File([new Uint8Array(4).fill(9)], "photo.png", {
          type: "image/png",
        });
        if (mode === "source-edit") {
          expect(
            storeA.replaceImageFile(qKey, originalSaved.id, editedFile, { persisted: newerSaved }),
          ).toBe(true);
        } else {
          announceA(
            targetRef.environmentId,
            targetRef.threadId,
          )([{ id: req, status: "cancelled" }]);
          expect(
            storeA.replaceImageFile(targetRef, originalSaved.id, editedFile, {
              persisted: newerSaved,
            }),
          ).toBe(true);
        }
        await vi.advanceTimersByTimeAsync(1000);

        // Tab B still holds originalSaved in memory and now processes cancellation.
        announceB(targetRef.environmentId, targetRef.threadId)([{ id: req, status: "cancelled" }]);
        await vi.advanceTimersByTimeAsync(1000);

        const stored = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        if (mode === "source-edit") {
          expect(stored.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([newerSaved]);
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments ?? []).toEqual([]);
        } else {
          expect(stored.state?.draftsByThreadKey?.[qKey]).toBeUndefined();
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([newerSaved]);
        }
        expect(
          tabB.useComposerDraftStore.getState().getComposerDraft(targetRef)?.nonPersistedImageIds,
        ).toEqual([originalSaved.id]);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("preserves a concurrent destination edit after verification failure on both cancellation rollback and syncPersistedAttachments", async () => {
    for (const mode of ["cancellation-rollback", "sync-persisted"] as const) {
      const backing = createMemoryStorage();
      let interceptNextWrite = false;
      let onIntercept: (() => void) | null = null;
      const racingStorage = {
        getItem: (key: string) => backing.getItem(key),
        removeItem: (key: string) => backing.removeItem(key),
        setItem: (key: string, value: string) => {
          backing.setItem(key, value);
          if (interceptNextWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
            interceptNextWrite = false;
            onIntercept?.();
          }
        },
      };
      vi.stubGlobal("localStorage", racingStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const draftModule = await import("./composerDraftStore");
        const { questionAttachmentDraftId } = await import("./questionAttachments");
        const { makeThreadRequestsResolvedAnnouncer } =
          await import("@t3tools/client-runtime/state/thread-requests");
        const { RuntimeRequestId } = await import("@t3tools/contracts");
        const store = draftModule.useComposerDraftStore.getState();
        const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`verify-race-${mode}`));
        const targetKey = scopedThreadKey(targetRef);
        const photo = makeImage({ id: "raced-photo", previewUrl: `blob:raced-${mode}` });
        const localSaved = {
          id: photo.id,
          name: photo.name,
          mimeType: photo.mimeType,
          sizeBytes: photo.sizeBytes,
          dataUrl: "data:image/png;base64,TE9DQUw=",
        };
        const concurrentSaved = {
          id: photo.id,
          name: photo.name,
          mimeType: photo.mimeType,
          sizeBytes: photo.sizeBytes,
          dataUrl: "data:image/png;base64,Q09OQ1VSUkVOVA==",
        };
        const writeConcurrentDest = () => {
          const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
          current.state.draftsByThreadKey[targetKey] = {
            ...(current.state.draftsByThreadKey[targetKey] ?? { prompt: "" }),
            attachments: [concurrentSaved],
          };
          backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
        };

        if (mode === "cancellation-rollback") {
          const req = RuntimeRequestId.make("req-cancel-race");
          const qKey = questionAttachmentDraftId(
            targetRef.environmentId,
            targetRef.threadId,
            req,
            "q1",
          );
          store.addImages(qKey, [photo]);
          await store.syncPersistedAttachments(qKey, [localSaved]);
          await vi.advanceTimersByTimeAsync(1000);

          onIntercept = writeConcurrentDest;
          interceptNextWrite = true;
          makeThreadRequestsResolvedAnnouncer(
            targetRef.environmentId,
            targetRef.threadId,
          )([{ id: req, status: "cancelled" }]);
          store.setPrompt(targetRef, "follow up");
          await vi.advanceTimersByTimeAsync(1000);

          const stored = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([
            concurrentSaved,
          ]);
          expect(stored.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([localSaved]);
          expect(store.getComposerDraft(targetRef)?.nonPersistedImageIds).toEqual([photo.id]);
        } else {
          store.addImages(targetRef, [photo]);
          onIntercept = writeConcurrentDest;
          interceptNextWrite = true;
          await store.syncPersistedAttachments(targetRef, [localSaved]);
          // Trigger a subsequent deferred flush on the same thread.
          store.setPrompt(targetRef, "typed later");
          await vi.advanceTimersByTimeAsync(1000);

          const stored = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([
            concurrentSaved,
          ]);
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe("typed later");
          expect(store.getComposerDraft(targetRef)?.nonPersistedImageIds).toEqual([photo.id]);
        }
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("atomically removes unchanged transfer additions during tight-quota partial verification rollback", async () => {
    const backing = createMemoryStorage();
    let maxChars = Number.POSITIVE_INFINITY;
    let interceptNextWrite = false;
    let onIntercept: (() => void) | null = null;
    const quotaRacingStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        if (key === COMPOSER_DRAFT_STORAGE_KEY && value.length > maxChars) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
        if (interceptNextWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
          interceptNextWrite = false;
          onIntercept?.();
        }
      },
    };
    vi.stubGlobal("localStorage", quotaRacingStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId, setQuestionAttachmentsAside } =
        await import("./questionAttachments");
      const store = draftModule.useComposerDraftStore.getState();
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("tight-partial-rb"));
      const targetKey = scopedThreadKey(targetRef);
      const qKey = questionAttachmentDraftId(
        targetRef.environmentId,
        targetRef.threadId,
        "req-tight-rb",
        "q1",
      );
      const photoA = makeImage({ id: "photo-a", name: "a.png", previewUrl: "blob:rb-a" });
      const photoB = makeImage({
        id: "photo-b",
        name: "b.png",
        previewUrl: "blob:rb-b",
        lastModified: 200,
      });
      const savedA = {
        id: photoA.id,
        name: photoA.name,
        mimeType: photoA.mimeType,
        sizeBytes: photoA.sizeBytes,
        dataUrl: `data:image/png;base64,${"A".repeat(2_000)}`,
      };
      const savedB = {
        id: photoB.id,
        name: photoB.name,
        mimeType: photoB.mimeType,
        sizeBytes: photoB.sizeBytes,
        dataUrl: `data:image/png;base64,${"B".repeat(2_000)}`,
      };
      store.addImages(qKey, [photoA, photoB]);
      await store.syncPersistedAttachments(qKey, [savedA, savedB]);
      await vi.advanceTimersByTimeAsync(1000);
      maxChars = ((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").length;

      // Simulate a concurrent destination write retaining only A (dropping B) right before readback.
      onIntercept = () => {
        const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        current.state.draftsByThreadKey[targetKey] = { prompt: "", attachments: [savedA] };
        backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
      };
      interceptNextWrite = true;

      expect(setQuestionAttachmentsAside(qKey, targetRef, targetRef)).toBe("storage");
      await vi.advanceTimersByTimeAsync(1000);

      const stored = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(stored.state?.draftsByThreadKey?.[targetKey]).toBeUndefined();
      expect(stored.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([savedA, savedB]);

      // Reload must recover both A and B on the question draft.
      vi.resetModules();
      const reloadedModule = await import("./composerDraftStore");
      expect(
        reloadedModule.useComposerDraftStore
          .getState()
          .getComposerDraft(qKey)
          ?.persistedAttachments.map((item) => item.id),
      ).toEqual(["photo-a", "photo-b"]);

      // Also verify fallback rollback when a concurrent edit changes A -> A:V2 under a 2-photo quota
      // (enough for 2 keys with 1 photo each, not 3 photos): full rollback exceeds quota, so fallback
      // restores B while preserving A:V2 and marking A non-persisted on the source draft.
      const { questionAttachmentDraftId: qKey2Fn, setQuestionAttachmentsAside: aside2 } =
        await import("./questionAttachments");
      const store2 = reloadedModule.useComposerDraftStore.getState();
      const qKey2 = qKey2Fn(targetRef.environmentId, targetRef.threadId, "req-tight-rb", "q1");
      const editedA = {
        ...savedA,
        dataUrl: `data:image/png;base64,${"E".repeat(2_000)}`,
      };
      maxChars += 250;
      onIntercept = () => {
        const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        current.state.draftsByThreadKey[targetKey] = { prompt: "", attachments: [editedA] };
        backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
      };
      interceptNextWrite = true;
      expect(aside2(qKey2, targetRef, targetRef)).toBe("storage");
      await vi.advanceTimersByTimeAsync(1000);

      const storedAfterFallback = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(storedAfterFallback.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([
        editedA,
      ]);
      expect(storedAfterFallback.state?.draftsByThreadKey?.[qKey2]?.attachments).toEqual([savedB]);
      expect(store2.getComposerDraft(qKey2)?.persistedAttachments).toEqual([savedB]);
      expect(store2.getComposerDraft(qKey2)?.nonPersistedImageIds).toEqual([photoA.id]);

      // When even fallback rollback fails quota completely, source memory reconciles against disk
      // instead of claiming unpersisted photos are saved, and destination remains untouched.
      onIntercept = () => {
        const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        current.state.draftsByThreadKey[targetKey] = { prompt: "", attachments: [editedA] };
        backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
        maxChars = 0;
      };
      interceptNextWrite = true;
      expect(aside2(qKey2, targetRef, targetRef)).toBe("storage");
      await vi.advanceTimersByTimeAsync(1000);

      const storedAfterZeroQuota = JSON.parse(
        backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterZeroQuota.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([
        editedA,
      ]);
      expect(store2.getComposerDraft(qKey2)?.persistedAttachments).toEqual([]);
      expect(store2.getComposerDraft(qKey2)?.nonPersistedImageIds).toEqual([photoA.id, photoB.id]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("prunes removed backup records on mixed overflow drafts without resurrecting removed photos or dropping overflow", async () => {
    const backing = createMemoryStorage();
    let maxChars = Number.POSITIVE_INFINITY;
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        if (key === COMPOSER_DRAFT_STORAGE_KEY && value.length > maxChars) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId } = await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const store = draftModule.useComposerDraftStore.getState();
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("mixed-overflow-backup"));
      const fillers = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
        makeImage({
          id: `filler-${index}`,
          name: `filler-${index}.png`,
          previewUrl: `blob:filler-${index}`,
          lastModified: 1_000 + index,
        }),
      );
      store.addImages(targetRef, fillers);

      const req = RuntimeRequestId.make("req-mixed-overflow");
      const qKey = questionAttachmentDraftId(
        targetRef.environmentId,
        targetRef.threadId,
        req,
        "q1",
      );
      const photoA = makeImage({
        id: "mixed-a",
        name: "a.png",
        previewUrl: "blob:mixed-a",
        lastModified: 90_001,
      });
      const photoB = makeImage({
        id: "mixed-b",
        name: "b.png",
        previewUrl: "blob:mixed-b",
        lastModified: 90_002,
      });
      const savedA = {
        id: photoA.id,
        name: photoA.name,
        mimeType: photoA.mimeType,
        sizeBytes: photoA.sizeBytes,
        dataUrl: `data:image/png;base64,${"A".repeat(2_000)}`,
      };
      const savedB = {
        id: photoB.id,
        name: photoB.name,
        mimeType: photoB.mimeType,
        sizeBytes: photoB.sizeBytes,
        dataUrl: `data:image/png;base64,${"B".repeat(2_000)}`,
      };
      store.addImages(qKey, [photoA, photoB]);
      await store.syncPersistedAttachments(qKey, [savedA, savedB]);
      await vi.advanceTimersByTimeAsync(1000);

      maxChars = ((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").length;
      store.setPrompt(targetRef, "X".repeat(200));

      makeThreadRequestsResolvedAnnouncer(
        targetRef.environmentId,
        targetRef.threadId,
      )([{ id: req, status: "cancelled" }]);

      // A moved live to slot 100 (unpersisted, backup retained on qKey), B stayed live as overflow.
      expect(store.getComposerDraft(targetRef)?.images.some((item) => item.id === photoA.id)).toBe(
        true,
      );
      expect(store.getComposerDraft(targetRef)?.nonPersistedImageIds).toContain(photoA.id);
      expect(store.getComposerDraft(qKey)?.images.map((item) => item.id)).toEqual([photoB.id]);
      expect(store.getComposerDraft(qKey)?.persistedAttachments.map((item) => item.id)).toEqual([
        photoB.id,
        photoA.id,
      ]);

      // Removing A from the thread must prune backup A while keeping live overflow B intact.
      store.removeImage(targetRef, photoA.id);
      expect(store.getComposerDraft(qKey)?.images.map((item) => item.id)).toEqual([photoB.id]);
      expect(store.getComposerDraft(qKey)?.persistedAttachments).toEqual([savedB]);

      maxChars = Number.POSITIVE_INFINITY;
      store.setPrompt(targetRef, "");
      await vi.advanceTimersByTimeAsync(1000);
      expect(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").not.toContain(savedA.dataUrl);

      // Reload and re-announce cancellation: B recovers, removed A never resurrects.
      vi.resetModules();
      const reloadedModule = await import("./composerDraftStore");
      await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer: reloadedAnnouncer } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const reloadedStore = reloadedModule.useComposerDraftStore.getState();
      reloadedAnnouncer(
        targetRef.environmentId,
        targetRef.threadId,
      )([{ id: req, status: "cancelled" }]);

      expect(reloadedStore.getComposerDraft(qKey)).toBeNull();
      expect(reloadedStore.getComposerDraft(targetRef)?.images.map((item) => item.id)).toEqual([
        photoB.id,
      ]);
      expect(reloadedStore.getComposerDraft(targetRef)?.persistedAttachments).toEqual([savedB]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("preserves unchanged saved photos during tight-quota fallback rollback when another tab edits a sibling photo", async () => {
    for (const strictSingleKeyQuota of [false, true] as const) {
      const backing = createMemoryStorage();
      let maxChars = Number.POSITIVE_INFINITY;
      let interceptNextWrite = false;
      let onIntercept: (() => void) | null = null;
      const quotaRacingStorage = {
        getItem: (key: string) => backing.getItem(key),
        removeItem: (key: string) => backing.removeItem(key),
        setItem: (key: string, value: string) => {
          if (key === COMPOSER_DRAFT_STORAGE_KEY && value.length > maxChars) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
          backing.setItem(key, value);
          if (interceptNextWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
            interceptNextWrite = false;
            onIntercept?.();
          }
        },
      };
      vi.stubGlobal("localStorage", quotaRacingStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const draftModule = await import("./composerDraftStore");
        const { questionAttachmentDraftId, setQuestionAttachmentsAside } =
          await import("./questionAttachments");
        const store = draftModule.useComposerDraftStore.getState();
        const targetRef = scopeThreadRef(
          TEST_ENVIRONMENT_ID,
          ThreadId.make(`tight-unchanged-${strictSingleKeyQuota}`),
        );
        const targetKey = scopedThreadKey(targetRef);
        const qKey = questionAttachmentDraftId(
          targetRef.environmentId,
          targetRef.threadId,
          "req-unchanged",
          "q1",
        );
        const photoA = makeImage({ id: "keep-a", name: "a.png", previewUrl: "blob:keep-a" });
        const photoB = makeImage({
          id: "edit-b",
          name: "b.png",
          previewUrl: "blob:edit-b",
          lastModified: 200,
        });
        const savedA = {
          id: photoA.id,
          name: photoA.name,
          mimeType: photoA.mimeType,
          sizeBytes: photoA.sizeBytes,
          dataUrl: `data:image/png;base64,${"A".repeat(2_000)}`,
        };
        const savedB = {
          id: photoB.id,
          name: photoB.name,
          mimeType: photoB.mimeType,
          sizeBytes: photoB.sizeBytes,
          dataUrl: `data:image/png;base64,${"B".repeat(2_000)}`,
        };
        const editedB = {
          ...savedB,
          dataUrl: `data:image/png;base64,${"E".repeat(2_000)}`,
        };
        store.addImages(qKey, [photoA, photoB]);
        await store.syncPersistedAttachments(qKey, [savedA, savedB]);
        await vi.advanceTimersByTimeAsync(1000);
        const singleKeySize = ((await backing.getItem(COMPOSER_DRAFT_STORAGE_KEY)) ?? "").length;
        maxChars = strictSingleKeyQuota ? singleKeySize : singleKeySize + 250;

        onIntercept = () => {
          const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
          current.state.draftsByThreadKey[targetKey] = {
            prompt: "",
            attachments: [savedA, editedB],
          };
          backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
        };
        interceptNextWrite = true;

        expect(setQuestionAttachmentsAside(qKey, targetRef, targetRef)).toBe("storage");
        await vi.advanceTimersByTimeAsync(1000);

        const stored = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        const allPersisted = [
          ...(stored.state?.draftsByThreadKey?.[qKey]?.attachments ?? []),
          ...(stored.state?.draftsByThreadKey?.[targetKey]?.attachments ?? []),
        ];
        expect(allPersisted).toContainEqual(savedA);
        expect(allPersisted).toContainEqual(editedB);
        if (strictSingleKeyQuota) {
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([
            savedA,
            editedB,
          ]);
          expect(store.getComposerDraft(qKey)?.nonPersistedImageIds).toEqual([
            photoA.id,
            photoB.id,
          ]);
        } else {
          expect(stored.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([savedA]);
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([editedB]);
          expect(store.getComposerDraft(qKey)?.persistedAttachments).toEqual([savedA]);
          expect(store.getComposerDraft(qKey)?.nonPersistedImageIds).toEqual([photoB.id]);
        }
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("preserves both photos under distinct ids when same-id images hold different bytes on transfer", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("same-id-bytes"));
      const targetKey = scopedThreadKey(targetRef);
      const req = RuntimeRequestId.make("req-same-id-bytes");
      const originalSaved = {
        id: "shared-photo",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,T0xEX1ZFUg==",
      };
      const newerSaved = {
        id: "shared-photo",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,TkVXX1ZFUg==",
      };
      const seedModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId: seedQuestionKey } = await import("./questionAttachments");
      const qKey = seedQuestionKey(targetRef.environmentId, targetRef.threadId, req, "q1");
      const [seedImg] = seedModule.hydrateImagesFromPersisted([originalSaved]);
      seedModule.useComposerDraftStore.getState().addImages(qKey, [seedImg!]);
      await seedModule.useComposerDraftStore
        .getState()
        .syncPersistedAttachments(qKey, [originalSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      await import("./questionAttachments");

      vi.resetModules();
      const tabB = await import("./composerDraftStore");
      await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer: announceB } =
        await import("@t3tools/client-runtime/state/thread-requests");

      // Tab A edits the saved question photo while stale Tab B cancels and syncs the original photo.
      const [editedHydrated] = tabA.hydrateImagesFromPersisted([newerSaved]);
      expect(
        tabA.useComposerDraftStore
          .getState()
          .replaceImageFile(qKey, originalSaved.id, editedHydrated!.file, {
            persisted: newerSaved,
          }),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);

      announceB(targetRef.environmentId, targetRef.threadId)([{ id: req, status: "cancelled" }]);
      await tabB.useComposerDraftStore
        .getState()
        .syncPersistedAttachments(targetRef, [originalSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      // Reload and replay cancellation: both old and newer photos must survive under distinct ids.
      vi.resetModules();
      const reloaded = await import("./composerDraftStore");
      await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer: announceReloaded } =
        await import("@t3tools/client-runtime/state/thread-requests");
      announceReloaded(
        targetRef.environmentId,
        targetRef.threadId,
      )([{ id: req, status: "cancelled" }]);
      await vi.advanceTimersByTimeAsync(1000);

      const reloadedStore = reloaded.useComposerDraftStore.getState();
      expect(reloadedStore.getComposerDraft(qKey)).toBeNull();
      const destDraft = reloadedStore.getComposerDraft(targetRef);
      expect(destDraft?.images).toHaveLength(2);
      expect(new Set(destDraft?.images.map((item) => item.id)).size).toBe(2);
      expect(destDraft?.persistedAttachments.map((item) => item.dataUrl).toSorted()).toEqual(
        [originalSaved.dataUrl, newerSaved.dataUrl].toSorted(),
      );
      const stored = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(stored.state?.draftsByThreadKey?.[qKey]).toBeUndefined();
      expect(
        stored.state?.draftsByThreadKey?.[targetKey]?.attachments
          .map((item: { dataUrl: string }) => item.dataUrl)
          .toSorted(),
      ).toEqual([originalSaved.dataUrl, newerSaved.dataUrl].toSorted());

      // Unsaved destination image with colliding id and different bytes must stay intact too.
      const unsavedDestRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("unsaved-collide"));
      const qKey2 = seedQuestionKey(
        unsavedDestRef.environmentId,
        unsavedDestRef.threadId,
        "req-unsaved-collide",
        "q1",
      );
      const [unsavedOld, savedNew] = reloaded.hydrateImagesFromPersisted([
        originalSaved,
        newerSaved,
      ]);
      reloadedStore.addImages(unsavedDestRef, [unsavedOld!]);
      reloadedStore.addImages(qKey2, [savedNew!]);
      await reloadedStore.syncPersistedAttachments(qKey2, [newerSaved]);
      const { setQuestionAttachmentsAside } = await import("./questionAttachments");
      const moved = setQuestionAttachmentsAside(qKey2, unsavedDestRef, unsavedDestRef);
      expect(Array.isArray(moved)).toBe(true);
      expect(moved).toHaveLength(1);
      expect((moved as string[])[0]).not.toBe(originalSaved.id);
      const unsavedDest = reloadedStore.getComposerDraft(unsavedDestRef);
      expect(unsavedDest?.images).toHaveLength(2);
      expect(unsavedDest?.images[0]?.file).toBe(unsavedOld!.file);
      expect(unsavedDest?.persistedAttachments).toEqual([
        { ...newerSaved, id: (moved as string[])[0] },
      ]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("reverts unchanged destination files and preserves concurrent destination files and source prompts on failed transfer rollback", async () => {
    const backing = createMemoryStorage();
    let interceptNextWrite = false;
    let onIntercept: (() => void) | null = null;
    const racingStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        backing.setItem(key, value);
        if (interceptNextWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
          interceptNextWrite = false;
          onIntercept?.();
        }
      },
    };
    vi.stubGlobal("localStorage", racingStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const { moveDraftAttachments, questionAttachmentDraftId, setQuestionAttachmentsAside } =
        await import("./questionAttachments");
      const store = draftModule.useComposerDraftStore.getState();

      // 1. Transfer photo + PDF, drop dest photo and concurrently add another file before readback.
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("rollback-files"));
      const targetKey = scopedThreadKey(targetRef);
      const qKey = questionAttachmentDraftId(
        targetRef.environmentId,
        targetRef.threadId,
        "req-files-rb",
        "q1",
      );
      const photo = makeImage({ id: "rb-photo", previewUrl: "blob:rb-photo" });
      const savedPhoto = {
        id: photo.id,
        name: photo.name,
        mimeType: photo.mimeType,
        sizeBytes: photo.sizeBytes,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      const pdf = makeFile("rb-pdf", "spec.pdf");
      const concurrentDestFile = {
        id: "concurrent-file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 12,
      };
      store.addImages(qKey, [photo]);
      store.addFiles(qKey, [pdf]);
      await store.syncPersistedAttachments(qKey, [savedPhoto]);
      await vi.advanceTimersByTimeAsync(1000);

      onIntercept = () => {
        const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        current.state.draftsByThreadKey[targetKey] = {
          prompt: "",
          attachments: [],
          files: [...(current.state.draftsByThreadKey[targetKey]?.files ?? []), concurrentDestFile],
        };
        backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
      };
      interceptNextWrite = true;

      expect(setQuestionAttachmentsAside(qKey, targetRef, targetRef)).toBe("storage");
      await vi.advanceTimersByTimeAsync(1000);

      const storedFiles = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(storedFiles.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([savedPhoto]);
      expect(
        storedFiles.state?.draftsByThreadKey?.[qKey]?.files.map((item: { id: string }) => item.id),
      ).toEqual([pdf.id]);
      expect(
        storedFiles.state?.draftsByThreadKey?.[targetKey]?.files.map(
          (item: { id: string }) => item.id,
        ),
      ).toEqual([concurrentDestFile.id]);

      // 2. Failed undo must preserve another tab's concurrent prompt written to the source draft.
      const undoThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("rollback-prompt"));
      const undoThreadKey = scopedThreadKey(undoThreadRef);
      const undoQKey = questionAttachmentDraftId(
        undoThreadRef.environmentId,
        undoThreadRef.threadId,
        "req-prompt-rb",
        "q1",
      );
      const undoPhoto = makeImage({ id: "undo-rb-photo", previewUrl: "blob:undo-rb-photo" });
      const undoSaved = {
        id: undoPhoto.id,
        name: undoPhoto.name,
        mimeType: undoPhoto.mimeType,
        sizeBytes: undoPhoto.sizeBytes,
        dataUrl: "data:image/png;base64,AgICAg==",
      };
      store.setPrompt(undoThreadRef, "old displaced answer");
      store.addImages(undoThreadRef, [undoPhoto]);
      await store.syncPersistedAttachments(undoThreadRef, [undoSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      onIntercept = () => {
        const current = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        current.state.draftsByThreadKey[undoThreadKey] = {
          prompt: "new prompt from another tab",
          attachments: [],
        };
        delete current.state.draftsByThreadKey[undoQKey];
        backing.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
      };
      interceptNextWrite = true;

      expect(
        moveDraftAttachments([undoThreadRef], undoQKey, new Set([undoPhoto.id]), {
          promptByTarget: [{ target: undoThreadRef, prompt: "" }],
        }),
      ).toBe("storage");
      await vi.advanceTimersByTimeAsync(1000);

      const storedPrompt = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(storedPrompt.state?.draftsByThreadKey?.[undoThreadKey]?.prompt).toBe(
        "new prompt from another tab",
      );
      expect(storedPrompt.state?.draftsByThreadKey?.[undoThreadKey]?.attachments).toEqual([
        undoSaved,
      ]);
      expect(storedPrompt.state?.draftsByThreadKey?.[undoQKey]).toBeUndefined();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("enforces the merged request-wide 100-attachment limit across concurrent tab saves on transfer", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("concurrent-limit"));
      const seedModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId: seedQuestionKey } = await import("./questionAttachments");
      const q0 = seedQuestionKey(targetRef.environmentId, targetRef.threadId, "req-limit", "q0");
      const q1 = seedQuestionKey(targetRef.environmentId, targetRef.threadId, "req-limit", "q1");
      const seedSaved = Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
        (_, index) => ({
          id: `seed-${index}`,
          name: `seed-${index}.png`,
          mimeType: "image/png",
          sizeBytes: 4,
          dataUrl: `data:image/png;base64,${btoa(`p${index.toString().padStart(3, "0")}`)}`,
        }),
      );
      const seedImages = seedModule.hydrateImagesFromPersisted(seedSaved);
      seedModule.useComposerDraftStore.getState().addImages(q0, seedImages);
      await seedModule.useComposerDraftStore.getState().syncPersistedAttachments(q0, seedSaved);
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      const { moveDraftAttachments: moveA } = await import("./questionAttachments");

      vi.resetModules();
      const tabB = await import("./composerDraftStore");

      // Tab A stages a displaced saved photo in the thread draft before Tab B fills slot 100.
      const displacedSaved = {
        id: "displaced-101",
        name: "displaced.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,ZGlzcA==",
      };
      const [displacedImg] = tabA.hydrateImagesFromPersisted([displacedSaved]);
      tabA.useComposerDraftStore.getState().setPrompt(targetRef, "displaced text");
      tabA.useComposerDraftStore.getState().addImages(targetRef, [displacedImg!]);
      await tabA.useComposerDraftStore
        .getState()
        .syncPersistedAttachments(targetRef, [displacedSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      // Tab B concurrently saves the final allowed photo onto sibling question q1.
      const tabBSaved = {
        id: "tab-b-100",
        name: "tab-b.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,dGFiQg==",
      };
      const [tabBImg] = tabB.hydrateImagesFromPersisted([tabBSaved]);
      tabB.useComposerDraftStore.getState().addImages(q1, [tabBImg!]);
      await tabB.useComposerDraftStore.getState().syncPersistedAttachments(q1, [tabBSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      // Tab A's undo must reject with "limit" before writing 101 attachments and keep source intact.
      expect(
        moveA([targetRef], q0, new Set([displacedSaved.id]), {
          maxDestinationAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          capacityScopeTargets: [q0, q1],
          promptByTarget: [{ target: targetRef, prompt: "" }],
        }),
      ).toBe("limit");

      const storeA = tabA.useComposerDraftStore.getState();
      expect(storeA.getComposerDraft(targetRef)?.prompt).toBe("displaced text");
      expect(storeA.getComposerDraft(targetRef)?.persistedAttachments).toEqual([displacedSaved]);
      expect(storeA.getComposerDraft(q0)?.images).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      );
      const stored = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(stored.state?.draftsByThreadKey?.[q0]?.attachments).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      );
      expect(stored.state?.draftsByThreadKey?.[q1]?.attachments).toEqual([tabBSaved]);
      expect(stored.state?.draftsByThreadKey?.[scopedThreadKey(targetRef)]?.attachments).toEqual([
        displacedSaved,
      ]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("reports concurrent-edit conflicts distinctly from storage failures", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("conflict-reason"));
      const originalSaved = {
        id: "conflict-photo",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,T0xEX1ZFUg==",
      };
      const editedSaved = {
        ...originalSaved,
        dataUrl: "data:image/png;base64,TkVXX1ZFUg==",
      };
      const seedModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId: seedQuestionKey } = await import("./questionAttachments");
      const qKey = seedQuestionKey(targetRef.environmentId, targetRef.threadId, "req-conf", "q1");
      const [seedImg] = seedModule.hydrateImagesFromPersisted([originalSaved]);
      seedModule.useComposerDraftStore.getState().addImages(qKey, [seedImg!]);
      await seedModule.useComposerDraftStore
        .getState()
        .syncPersistedAttachments(qKey, [originalSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      vi.resetModules();
      await import("./composerDraftStore");
      const { setQuestionAttachmentsAside: setAsideB } = await import("./questionAttachments");

      const [editedHydrated] = tabA.hydrateImagesFromPersisted([editedSaved]);
      expect(
        tabA.useComposerDraftStore
          .getState()
          .replaceImageFile(qKey, originalSaved.id, editedHydrated!.file, {
            persisted: editedSaved,
          }),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);

      expect(setAsideB(qKey, targetRef, targetRef)).toBe("conflict");
      const stored = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(stored.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([editedSaved]);
      expect(stored.state?.draftsByThreadKey?.[scopedThreadKey(targetRef)]).toBeUndefined();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("normalizes malformed version 9 storage records before merging subsequent prompt saves", async () => {
    const sharedStorage = createMemoryStorage();
    const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("malformed-v9"));
    const targetKey = scopedThreadKey(targetRef);
    sharedStorage.setItem(
      COMPOSER_DRAFT_STORAGE_KEY,
      JSON.stringify({
        version: 9,
        state: {
          draftsByThreadKey: {
            [targetKey]: { prompt: "initial", attachments: null },
          },
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
          stickyOptionsByModelByProvider: null,
        },
      }),
    );
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const store = draftModule.useComposerDraftStore.getState();
      expect(store.getComposerDraft(targetRef)?.prompt).toBe("initial");

      store.setPrompt(targetRef, "updated prompt");
      await vi.advanceTimersByTimeAsync(1000);

      const stored = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(stored.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe("updated prompt");
      expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("rejects transfer prompt overrides with conflict when another tab changed the source prompt or thread contexts", async () => {
    for (const mode of ["prompt", "thread-contexts"] as const) {
      const sharedStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const targetRef = scopeThreadRef(
          TEST_ENVIRONMENT_ID,
          ThreadId.make(`undo-conflict-${mode}`),
        );
        const targetKey = scopedThreadKey(targetRef);
        const mentioned = threadContextRecord(
          scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`ctx-${mode}`)),
          "Mentioned thread",
        );
        const otherContext = threadContextRecord(
          scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`ctx-other-${mode}`)),
          "Other thread",
        );
        const savedPhoto = {
          id: `undo-conflict-photo-${mode}`,
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: 4,
          dataUrl: "data:image/png;base64,AQEBAQ==",
        };
        const tabA = await import("./composerDraftStore");
        const { moveDraftAttachments: moveA, questionAttachmentDraftId: qIdA } =
          await import("./questionAttachments");
        const qKey = qIdA(targetRef.environmentId, targetRef.threadId, `req-${mode}`, "q1");
        const [photoA] = tabA.hydrateImagesFromPersisted([savedPhoto]);
        const storeA = tabA.useComposerDraftStore.getState();
        storeA.setPrompt(targetRef, "displaced answer");
        storeA.addThreadContexts(targetRef, [mentioned], { appendReference: false });
        storeA.addImages(targetRef, [photoA!]);
        await storeA.syncPersistedAttachments(targetRef, [savedPhoto]);
        await vi.advanceTimersByTimeAsync(1000);

        vi.resetModules();
        const tabB = await import("./composerDraftStore");
        const storeB = tabB.useComposerDraftStore.getState();
        if (mode === "prompt") {
          storeB.setPrompt(targetRef, "Tab B newer prompt");
        } else {
          storeB.addThreadContexts(targetRef, [otherContext], { appendReference: false });
        }
        await vi.advanceTimersByTimeAsync(1000);

        // Tab A's stale undo must abort with "conflict" and leave Tab B's stored draft intact.
        expect(
          moveA([targetRef], qKey, new Set([savedPhoto.id]), {
            promptByTarget: [
              {
                target: targetRef,
                prompt: mode === "prompt" ? "" : "displaced answer",
                ...(mode === "thread-contexts"
                  ? { removeThreadContextIds: new Set([mentioned.contextId]) }
                  : {}),
              },
            ],
          }),
        ).toBe("conflict");

        expect(storeA.getComposerDraft(qKey)).toBeNull();
        expect(storeA.getComposerDraft(targetRef)?.prompt).toBe("displaced answer");
        expect(storeA.getComposerDraft(targetRef)?.persistedAttachments).toEqual([savedPhoto]);
        const stored = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        expect(stored.state?.draftsByThreadKey?.[qKey]).toBeUndefined();
        expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([savedPhoto]);
        if (mode === "prompt") {
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe("Tab B newer prompt");
        } else {
          expect(stored.state?.draftsByThreadKey?.[targetKey]?.threadContexts).toEqual([
            mentioned,
            otherContext,
          ]);
        }
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("persists file-only capacity-constrained transfers directly and rejects read errors or merged overflows", async () => {
    const sharedStorage = createMemoryStorage();
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("file-only-limit"));
      const seedModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId: seedQId } = await import("./questionAttachments");
      const q0 = seedQId(targetRef.environmentId, targetRef.threadId, "req-file-limit", "q0");
      const q1 = seedQId(targetRef.environmentId, targetRef.threadId, "req-file-limit", "q1");
      const seedSaved = Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
        (_, index) => ({
          id: `file-lim-${index}`,
          name: `file-lim-${index}.png`,
          mimeType: "image/png",
          sizeBytes: 4,
          dataUrl: `data:image/png;base64,${btoa(`f${index.toString().padStart(3, "0")}`)}`,
        }),
      );
      const seedImages = seedModule.hydrateImagesFromPersisted(seedSaved);
      seedModule.useComposerDraftStore.getState().addImages(q0, seedImages);
      await seedModule.useComposerDraftStore.getState().syncPersistedAttachments(q0, seedSaved);
      await vi.advanceTimersByTimeAsync(1000);

      // 1. File-only transfer writes synchronously before any debounce timer fires, so a concurrent
      // Tab B save cannot race a deferred write into 101 attachments on disk.
      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      const { moveDraftAttachments: moveA } = await import("./questionAttachments");
      const storeA = tabA.useComposerDraftStore.getState();
      const file1 = makeFile("moved-file-100", "spec.pdf");
      storeA.addFiles(targetRef, [file1], { appendReference: true });

      expect(
        moveA([targetRef], q0, new Set([file1.id]), {
          maxDestinationAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          capacityScopeTargets: [q0, q1],
        }),
      ).toEqual([file1.id]);

      // Persisted immediately without advancing timers; source cleared on disk.
      const storedImmediately = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedImmediately.state?.draftsByThreadKey?.[q0]?.files).toEqual([
        expect.objectContaining({ id: file1.id }),
      ]);
      expect(
        storedImmediately.state?.draftsByThreadKey?.[scopedThreadKey(targetRef)],
      ).toBeUndefined();

      // 2. When Tab B fills slot 100 before Tab A's file-only transfer, Tab A rejects with "limit".
      vi.resetModules();
      const tabB = await import("./composerDraftStore");
      const { moveDraftAttachments: moveB } = await import("./questionAttachments");
      const storeB = tabB.useComposerDraftStore.getState();
      const fileOverflow = makeFile("file-101", "extra.pdf");
      storeB.addFiles(targetRef, [fileOverflow], { appendReference: true });
      expect(
        moveB([targetRef], q1, new Set([fileOverflow.id]), {
          maxDestinationAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          capacityScopeTargets: [q0, q1],
        }),
      ).toBe("limit");
      expect(storeB.getComposerDraft(targetRef)?.files.map((file) => file.id)).toEqual([
        fileOverflow.id,
      ]);
      expect(storeB.getComposerDraft(q1)).toBeNull();

      // 3. Storage read errors during a file-only transfer reject cleanly with "storage".
      failReads = true;
      expect(
        moveB([targetRef], q1, new Set([fileOverflow.id]), {
          maxDestinationAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          capacityScopeTargets: [q0, q1],
        }),
      ).toBe("storage");
      expect(storeB.getComposerDraft(targetRef)?.files.map((file) => file.id)).toEqual([
        fileOverflow.id,
      ]);
      expect(storeB.getComposerDraft(q1)).toBeNull();
    } finally {
      failReads = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("enforces merged storage and preparing-image limits on cancellation while retaining overflow on question drafts", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("cancel-merged-limit"));
      const targetKey = scopedThreadKey(targetRef);
      const req = RuntimeRequestId.make("req-cancel-merged-limit");

      const seedModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId: seedQId } = await import("./questionAttachments");
      const qKey = seedQId(targetRef.environmentId, targetRef.threadId, req, "q1");
      const threadSaved = Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
        (_, index) => ({
          id: `thr-${index}`,
          name: `thr-${index}.png`,
          mimeType: "image/png",
          sizeBytes: 4,
          dataUrl: `data:image/png;base64,${btoa(`t${index.toString().padStart(3, "0")}`)}`,
        }),
      );
      const qSaved = {
        id: "q-saved-1",
        name: "question.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,cV8x",
      };
      const seedStore = seedModule.useComposerDraftStore.getState();
      seedStore.addImages(targetRef, seedModule.hydrateImagesFromPersisted(threadSaved));
      await seedStore.syncPersistedAttachments(targetRef, threadSaved);
      seedStore.addImages(qKey, seedModule.hydrateImagesFromPersisted([qSaved]));
      await seedStore.syncPersistedAttachments(qKey, [qSaved]);
      await vi.advanceTimersByTimeAsync(1000);

      // Load Tab A (stale: sees 99 thread photos + 1 saved question photo) and Tab B.
      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      await import("./questionAttachments");
      const { addPreparingComposerImages: addPrepA, removePreparingComposerImages: removePrepA } =
        await import("./components/chat/preparingComposerImages");
      const { makeThreadRequestsResolvedAnnouncer: announceA } =
        await import("@t3tools/client-runtime/state/thread-requests");

      vi.resetModules();
      const tabB = await import("./composerDraftStore");
      const tabBPhoto = {
        id: "tab-b-slot-100",
        name: "slot100.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,YjEwMA==",
      };
      const storeB = tabB.useComposerDraftStore.getState();
      storeB.addImages(targetRef, tabB.hydrateImagesFromPersisted([tabBPhoto]));
      await storeB.syncPersistedAttachments(targetRef, [...threadSaved, tabBPhoto]);
      await vi.advanceTimersByTimeAsync(1000);

      // Tab A processes cancellation: disk already has 100 photos on thread, so q-saved-1 must stay
      // on qKey as overflow (never writing 101 to disk and never dropping qKey).
      announceA(targetRef.environmentId, targetRef.threadId)([{ id: req, status: "cancelled" }]);
      await vi.advanceTimersByTimeAsync(1000);

      const storeA = tabA.useComposerDraftStore.getState();
      expect(storeA.getComposerDraft(targetRef)?.images).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      );
      expect(storeA.getComposerDraft(qKey)?.images.map((item) => item.id)).toEqual([qSaved.id]);
      expect(storeA.getComposerDraft(qKey)?.persistedAttachments).toEqual([qSaved]);
      const stored = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(stored.state?.draftsByThreadKey?.[targetKey]?.attachments).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      );
      expect(stored.state?.draftsByThreadKey?.[qKey]?.attachments).toEqual([qSaved]);

      // Also verify preparing images on the thread reserve slots on cancellation.
      const prepRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("cancel-prep-limit"));
      const prepKey = scopedThreadKey(prepRef);
      const prepReq = RuntimeRequestId.make("req-cancel-prep");
      const prepQKey = seedQId(prepRef.environmentId, prepRef.threadId, prepReq, "q1");
      storeA.addImages(prepRef, tabA.hydrateImagesFromPersisted(threadSaved));
      const prepQSaved = { ...qSaved, id: "q-prep-overflow" };
      storeA.addImages(prepQKey, tabA.hydrateImagesFromPersisted([prepQSaved]));
      await storeA.syncPersistedAttachments(prepQKey, [prepQSaved]);
      addPrepA(prepKey, [
        {
          id: "prep-slot-100",
          name: "prep.png",
          file: new File([new Uint8Array(4).fill(5)], "prep.png", { type: "image/png" }),
          hidden: false,
        },
      ]);
      try {
        announceA(prepRef.environmentId, prepRef.threadId)([{ id: prepReq, status: "cancelled" }]);
        await vi.advanceTimersByTimeAsync(1000);

        expect(storeA.getComposerDraft(prepRef)?.images).toHaveLength(
          PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
        );
        expect(storeA.getComposerDraft(prepQKey)?.images.map((item) => item.id)).toEqual([
          prepQSaved.id,
        ]);
        expect(storeA.getComposerDraft(prepQKey)?.persistedAttachments).toEqual([prepQSaved]);
      } finally {
        removePrepA(prepKey, new Set(["prep-slot-100"]));
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("preserves another tab's newer prompt after displaced answers flush on both option set-aside and cancellation", async () => {
    for (const mode of ["cancel", "option-before", "option-during-debounce"] as const) {
      const sharedStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const { RuntimeRequestId } = await import("@t3tools/contracts");
        const { userInputDraftKey } = await import("@t3tools/client-runtime/state/thread-requests");
        const targetRef = scopeThreadRef(
          TEST_ENVIRONMENT_ID,
          ThreadId.make(`concurrent-displaced-${mode}`),
        );
        const targetKey = scopedThreadKey(targetRef);
        const req = RuntimeRequestId.make(`req-${mode}`);
        const ctxA = threadContextRecord(
          scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`ctx-a-${mode}`)),
          "Context A",
        );
        const ctxB = threadContextRecord(
          scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`ctx-b-${mode}`)),
          "Context B",
        );

        const seedModule = await import("./composerDraftStore");
        const { questionAttachmentDraftId: seedQId } = await import("./questionAttachments");
        const qKey = seedQId(targetRef.environmentId, targetRef.threadId, req, "q1");
        const qFile = makeFile(`q-file-${mode}`, "notes.txt");
        const qFileRef = formatInlineContextReference(fileContextReference(qFile));
        const seedStore = seedModule.useComposerDraftStore.getState();
        seedStore.setPrompt(targetRef, "Original prompt");
        seedStore.addFiles(qKey, [qFile]);
        seedStore.setThreadContexts(qKey, [ctxA]);
        await vi.advanceTimersByTimeAsync(1000);

        vi.resetModules();
        const tabA = await import("./composerDraftStore");
        const { setQuestionAttachmentsAside: setAsideA, usePendingUserInputAnswers: answersA } =
          await import("./questionAttachments");
        const { makeThreadRequestsResolvedAnnouncer: announceA } =
          await import("@t3tools/client-runtime/state/thread-requests");
        const storeA = tabA.useComposerDraftStore.getState();

        vi.resetModules();
        const tabB = await import("./composerDraftStore");
        const storeB = tabB.useComposerDraftStore.getState();
        const answer = `Custom answer ${formatInlineContextReference(threadContextReference(ctxA))}`;

        if (mode !== "option-during-debounce") {
          storeB.setPrompt(targetRef, "Tab B newer prompt");
          storeB.addThreadContexts(targetRef, [ctxB], { appendReference: false });
          await vi.advanceTimersByTimeAsync(1000);
        }

        if (mode === "cancel") {
          answersA.setState({
            [userInputDraftKey(targetRef.environmentId, targetRef.threadId, req)]: {
              q1: { customAnswer: answer },
            },
          });
          announceA(
            targetRef.environmentId,
            targetRef.threadId,
          )([{ id: req, status: "cancelled" }]);
        } else {
          expect(setAsideA(qKey, targetRef, targetRef)).toEqual([qFile.id]);
          const carried = storeA.carryDisplacedAnswers(targetRef, [answer], {
            threadContexts: [ctxA],
          });
          expect(carried.changed).toBe(true);
        }

        if (mode === "option-during-debounce") {
          // Tab B saves its newer prompt and context to storage before Tab A's 300ms debounce fires.
          const rawDuringDebounce = JSON.parse(
            sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
          );
          rawDuringDebounce.state.draftsByThreadKey[targetKey].prompt =
            `Tab B newer prompt ${qFileRef}`;
          rawDuringDebounce.state.draftsByThreadKey[targetKey].threadContexts = [ctxB];
          sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawDuringDebounce));
          await vi.advanceTimersByTimeAsync(1000);
        } else {
          // Newer stored prompt survives immediately before the debounce timer expires.
          const storedBeforeDebounce = JSON.parse(
            sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
          );
          expect(storedBeforeDebounce.state?.draftsByThreadKey?.[targetKey]?.prompt).toContain(
            "Tab B newer prompt",
          );
          await vi.advanceTimersByTimeAsync(1000);
        }

        const storedAfterDebounce = JSON.parse(
          sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
        );
        expect(storedAfterDebounce.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe(
          `Tab B newer prompt ${qFileRef}\n\n${answer}`,
        );
        expect(
          storedAfterDebounce.state?.draftsByThreadKey?.[targetKey]?.threadContexts?.map(
            (record: { contextId: string }) => record.contextId,
          ),
        ).toEqual(expect.arrayContaining([ctxA.contextId, ctxB.contextId]));
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("suppresses stale pending prompt writes after undo returns conflict while flushing unrelated pending edits", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(
        TEST_ENVIRONMENT_ID,
        ThreadId.make("rejected-undo-debounce"),
      );
      const otherRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("unrelated-thread"));
      const targetKey = scopedThreadKey(targetRef);
      const otherKey = scopedThreadKey(otherRef);

      const tabA = await import("./composerDraftStore");
      const {
        moveDraftAttachments: moveA,
        questionAttachmentDraftId: qIdA,
        setQuestionAttachmentsAside: setAsideA,
      } = await import("./questionAttachments");
      const qKey = qIdA(targetRef.environmentId, targetRef.threadId, "req-rejected-undo", "q1");
      const qFile = makeFile("rejected-undo-file", "notes.txt");
      const storeA = tabA.useComposerDraftStore.getState();
      storeA.addFiles(qKey, [qFile]);
      await vi.advanceTimersByTimeAsync(1000);

      // Set aside file (direct persist) and custom answer (pending 300ms debounce) plus unrelated edits.
      expect(setAsideA(qKey, targetRef, targetRef)).toEqual([qFile.id]);
      storeA.carryDisplacedAnswers(targetRef, ["Displaced custom answer"]);
      storeA.setRuntimeMode(targetRef, "full-access");
      storeA.setPrompt(otherRef, "Unrelated pending draft");

      // Before Tab A's 300ms debounce expires, another tab updates targetRef's stored prompt.
      const storedBeforeUndo = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      storedBeforeUndo.state.draftsByThreadKey[targetKey].prompt = "Tab B newer prompt";
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(storedBeforeUndo));

      // Undo rejects with "conflict".
      expect(
        moveA([targetRef], qKey, new Set([qFile.id]), {
          promptByTarget: [{ target: targetRef, prompt: "" }],
        }),
      ).toBe("conflict");

      // Advance well past the 300ms debounce: Tab B's prompt must survive, while unrelated edits persist.
      await vi.advanceTimersByTimeAsync(1000);
      const storedAfterDebounce = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterDebounce.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe(
        "Tab B newer prompt",
      );
      expect(storedAfterDebounce.state?.draftsByThreadKey?.[targetKey]?.runtimeMode).toBe(
        "full-access",
      );
      expect(storedAfterDebounce.state?.draftsByThreadKey?.[otherKey]?.prompt).toBe(
        "Unrelated pending draft",
      );

      // Text-only undo also rejects with "conflict" and suppresses its pending displaced prompt write.
      const textOnlyRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("text-only-undo"));
      const textOnlyKey = scopedThreadKey(textOnlyRef);
      storeA.setPrompt(textOnlyRef, "Base");
      await vi.advanceTimersByTimeAsync(1000);
      storeA.carryDisplacedAnswers(textOnlyRef, ["Text-only displaced"]);
      const rawTextOnly = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawTextOnly.state.draftsByThreadKey[textOnlyKey].prompt = "Tab B text-only edit";
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawTextOnly));
      expect(storeA.updatePromptWithoutConflict(textOnlyRef, "Base")).toBe("conflict");
      await vi.advanceTimersByTimeAsync(1000);
      const storedAfterTextOnly = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterTextOnly.state?.draftsByThreadKey?.[textOnlyKey]?.prompt).toBe(
        "Tab B text-only edit",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("blocks preparing-image completion and unreadable-storage file cancellation from exceeding 100 stored attachments", async () => {
    const sharedStorage = createMemoryStorage();
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("cancel-cap-guards"));
      const targetKey = scopedThreadKey(targetRef);
      const req = RuntimeRequestId.make("req-read-fail-cancel");

      const seedModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId: seedQId } = await import("./questionAttachments");
      const qKey = seedQId(targetRef.environmentId, targetRef.threadId, req, "q1");
      const seedFiles = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
        makeFile(`seed-file-${index}`, `file-${index}.txt`),
      );
      const qFile = makeFile("q-cancel-file", "question.txt");
      const seedStore = seedModule.useComposerDraftStore.getState();
      seedStore.addFiles(targetRef, seedFiles);
      seedStore.addFiles(qKey, [qFile]);
      await vi.advanceTimersByTimeAsync(1000);

      // Load Tab A (sees 99 thread files + 1 question file).
      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer: announceA } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const storeA = tabA.useComposerDraftStore.getState();

      // Tab B saves the 100th file onto targetRef.
      vi.resetModules();
      const tabB = await import("./composerDraftStore");
      tabB.useComposerDraftStore
        .getState()
        .addFiles(targetRef, [makeFile("tab-b-file-100", "slot-100.txt")]);
      await vi.advanceTimersByTimeAsync(1000);

      // 1. Temporary storage read failure during file-only cancellation must fail closed and
      // keep qFile on qKey even after storage reads recover and debounced saves flush.
      failReads = true;
      announceA(targetRef.environmentId, targetRef.threadId)([{ id: req, status: "cancelled" }]);
      failReads = false;
      await vi.advanceTimersByTimeAsync(1000);

      expect(storeA.getComposerDraft(targetRef)?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      );
      expect(storeA.getComposerDraft(qKey)?.files.map((file) => file.id)).toEqual([qFile.id]);
      const storedAfterCancel = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterCancel.state?.draftsByThreadKey?.[targetKey]?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      );
      expect(
        storedAfterCancel.state?.draftsByThreadKey?.[qKey]?.files.map(
          (file: { id: string }) => file.id,
        ),
      ).toEqual([qFile.id]);

      // 2. Preparing image finishing through addImages/appendPersistedAttachments when storage
      // already holds 100 attachments must be rejected and never persist 101 attachments.
      const overflowPhotoRecord = {
        id: "prep-overflow-101",
        name: "overflow.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,b3Zlcg==",
      };
      const [overflowPhoto] = tabA.hydrateImagesFromPersisted([overflowPhotoRecord]);
      const capacityExceeded: string[] = [];
      expect(
        storeA.addImages(targetRef, [overflowPhoto!], {
          failClosedOnStorageError: true,
          onCapacityExceeded: (image) => capacityExceeded.push(image.name),
        }),
      ).toEqual([]);
      expect(capacityExceeded).toEqual(["overflow.png"]);
      expect(storeA.getComposerDraft(targetRef)?.images ?? []).toEqual([]);

      // 3. Even if Tab B fills slot 100 between addImages and appendPersistedAttachments,
      // appendPersistedAttachments enforces the merged 100-attachment cap and rolls back.
      const raceRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("append-race-cap"));
      const raceKey = scopedThreadKey(raceRef);
      storeA.addFiles(raceRef, seedFiles);
      await vi.advanceTimersByTimeAsync(1000);
      const racePhotoRecord = {
        id: "race-photo-101",
        name: "race.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,cmFjZQ==",
      };
      const [racePhoto] = tabA.hydrateImagesFromPersisted([racePhotoRecord]);
      expect(storeA.addImages(raceRef, [racePhoto!])).toEqual([racePhotoRecord.id]);
      // Another tab fills slot 100 before appendPersistedAttachments persists racePhoto.
      const rawBeforeAppend = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      rawBeforeAppend.state.draftsByThreadKey[raceKey].files.push({
        id: "tab-b-race-100",
        name: "race-100.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      });
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawBeforeAppend));
      expect(
        await storeA.appendPersistedAttachments(raceRef, [racePhoto!], [racePhotoRecord]),
      ).toBe("limit");
      await vi.advanceTimersByTimeAsync(1000);
      expect(storeA.getComposerDraft(raceRef)?.images ?? []).toEqual([]);
      const storedAfterAppend = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterAppend.state?.draftsByThreadKey?.[raceKey]?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      );
      expect(storedAfterAppend.state?.draftsByThreadKey?.[raceKey]?.attachments ?? []).toEqual([]);
    } finally {
      failReads = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("never deletes previously saved or edited images during appendPersistedAttachments rollback on failed reads or overflow", async () => {
    const sharedStorage = createMemoryStorage();
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("saved-edit-rollback"));
      const targetKey = scopedThreadKey(targetRef);
      const draftModule = await import("./composerDraftStore");
      const store = draftModule.useComposerDraftStore.getState();

      const originalRecord = {
        id: "capture-edit-1",
        name: "capture.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,T1JJRw==",
      };
      const editedRecord = {
        ...originalRecord,
        sizeBytes: 6,
        dataUrl: "data:image/png;base64,RURJVEVE",
      };
      const [originalImage] = draftModule.hydrateImagesFromPersisted([originalRecord]);
      store.addImages(targetRef, [originalImage!]);
      expect(
        await store.appendPersistedAttachments(targetRef, [originalImage!], [originalRecord]),
      ).toBe("ok");

      const editedFile = new File([new Uint8Array([1, 2, 3, 4, 5, 6])], "capture.png", {
        type: "image/png",
      });
      expect(
        store.replaceImageFile(targetRef, originalRecord.id, editedFile, {
          persisted: editedRecord,
        }),
      ).toBe(true);
      const editedLive = store.getComposerDraft(targetRef)?.images[0];
      expect(editedLive).toBeDefined();
      if (!editedLive) {
        throw new Error("expected edited image in draft");
      }

      // Retrying appendPersistedAttachments for the already-saved edited image while storage reads fail
      // must keep the edited image intact in both memory and durable storage.
      failReads = true;
      expect(
        await store.appendPersistedAttachments(targetRef, [editedLive], [originalRecord]),
      ).toBe("storage");
      failReads = false;
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(targetRef)?.images.map((image) => image.id)).toEqual([
        originalRecord.id,
      ]);
      expect(store.getComposerDraft(targetRef)?.images[0]?.file).toBe(editedFile);
      expect(store.getComposerDraft(targetRef)?.persistedAttachments).toEqual([editedRecord]);
      const storedAfterReadFail = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterReadFail.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([
        editedRecord,
      ]);

      // In a mixed batch (already-saved edited image + newly added overflow image), only the newly
      // added image rolls back when durable storage reaches 100 attachments.
      const fillerFiles = Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2 },
        (_, index) => makeFile(`edit-filler-${index}`, `filler-${index}.txt`),
      );
      store.addFiles(targetRef, fillerFiles);
      const newOverflowRecord = {
        id: "new-overflow-101",
        name: "new-overflow.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,TkVXMQ==",
      };
      const [newOverflowImage] = draftModule.hydrateImagesFromPersisted([newOverflowRecord]);
      expect(store.addImages(targetRef, [newOverflowImage!])).toEqual([newOverflowRecord.id]);
      const rawBeforeMixed = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      rawBeforeMixed.state.draftsByThreadKey[targetKey].files.push({
        id: "tab-b-slot-100",
        name: "slot-100.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
      });
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawBeforeMixed));

      expect(
        await store.appendPersistedAttachments(
          targetRef,
          [editedLive, newOverflowImage!],
          [originalRecord, newOverflowRecord],
        ),
      ).toBe("limit");
      await vi.advanceTimersByTimeAsync(1000);

      expect(store.getComposerDraft(targetRef)?.images.map((image) => image.id)).toEqual([
        originalRecord.id,
      ]);
      expect(store.getComposerDraft(targetRef)?.persistedAttachments).toEqual([editedRecord]);
      const storedAfterMixed = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterMixed.state?.draftsByThreadKey?.[targetKey]?.attachments).toEqual([
        editedRecord,
      ]);
    } finally {
      failReads = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("commits text-only undo immediately so another tab saving during the 300ms window is never overwritten", async () => {
    const sharedStorage = createMemoryStorage();
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("text-undo-window"));
      const otherRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("text-undo-other"));
      const targetKey = scopedThreadKey(targetRef);
      const otherKey = scopedThreadKey(otherRef);

      const tabA = await import("./composerDraftStore");
      const storeA = tabA.useComposerDraftStore.getState();
      storeA.setPrompt(targetRef, "Original prompt");
      await vi.advanceTimersByTimeAsync(1000);

      // Persist the displaced answer so undoing back to "Original prompt" changes prompt vs baseline.
      storeA.carryDisplacedAnswers(targetRef, ["Displaced answer"]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(
        JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string).state
          ?.draftsByThreadKey?.[targetKey]?.prompt,
      ).toBe("Original prompt\n\nDisplaced answer");

      // Storage read failure during text-only undo must fail closed without mutating memory.
      failReads = true;
      expect(storeA.updatePromptWithoutConflict(targetRef, "Original prompt")).toBe("storage");
      expect(storeA.getComposerDraft(targetRef)?.prompt).toBe(
        "Original prompt\n\nDisplaced answer",
      );
      failReads = false;

      // Text-only undo commits immediately to durable storage with no deferred prompt flush.
      expect(storeA.updatePromptWithoutConflict(targetRef, "Original prompt")).toBe("ok");
      expect(
        JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string).state
          ?.draftsByThreadKey?.[targetKey]?.prompt,
      ).toBe("Original prompt");

      // Within the 300ms window, Tab B saves a newer prompt directly to durable storage.
      await vi.advanceTimersByTimeAsync(50);
      const rawDuringWindow = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      rawDuringWindow.state.draftsByThreadKey[targetKey].prompt = "Tab B edit during 300ms window";
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawDuringWindow));

      // Advance well past 300ms and also flush an unrelated edit from Tab A: Tab B's prompt must survive.
      await vi.advanceTimersByTimeAsync(1000);
      expect(
        JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string).state
          ?.draftsByThreadKey?.[targetKey]?.prompt,
      ).toBe("Tab B edit during 300ms window");

      storeA.setPrompt(otherRef, "Unrelated Tab A edit");
      await vi.advanceTimersByTimeAsync(1000);
      const storedAfterUnrelated = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterUnrelated.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe(
        "Tab B edit during 300ms window",
      );
      expect(storedAfterUnrelated.state?.draftsByThreadKey?.[otherKey]?.prompt).toBe(
        "Unrelated Tab A edit",
      );
    } finally {
      failReads = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("preserves pending local threadContexts when persisting displaced answers alongside concurrent stored contexts", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("displaced-local-ctx"));
      const targetKey = scopedThreadKey(targetRef);
      const ctxLocal = threadContextRecord(
        scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("ctx-local-pending")),
        "Local Pending Thread",
      );
      const ctxDisplaced = threadContextRecord(
        scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("ctx-displaced-answer")),
        "Displaced Answer Thread",
      );
      const ctxStored = threadContextRecord(
        scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("ctx-concurrent-stored")),
        "Concurrent Stored Thread",
      );

      const seedModule = await import("./composerDraftStore");
      seedModule.useComposerDraftStore.getState().setPrompt(targetRef, "Base prompt");
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      const storeA = tabA.useComposerDraftStore.getState();

      // Tab A adds a pending local thread context (with its inline chip in the prompt) and then
      // carries a displaced answer with another thread context before the debounce fires.
      storeA.addThreadContexts(targetRef, [ctxLocal]);
      const localChip = formatInlineContextReference(threadContextReference(ctxLocal));
      const displacedAnswer = `Displaced ${formatInlineContextReference(threadContextReference(ctxDisplaced))}`;
      expect(
        storeA.carryDisplacedAnswers(targetRef, [displacedAnswer], {
          threadContexts: [ctxDisplaced],
        }).changed,
      ).toBe(true);

      // Before Tab A's debounce flushes, another tab saves a concurrent thread context in storage.
      const rawDuringDebounce = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      rawDuringDebounce.state.draftsByThreadKey[targetKey].threadContexts = [ctxStored];
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawDuringDebounce));

      await vi.advanceTimersByTimeAsync(1000);

      const storedAfterFlush = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterFlush.state?.draftsByThreadKey?.[targetKey]?.prompt).toContain(localChip);
      expect(storedAfterFlush.state?.draftsByThreadKey?.[targetKey]?.prompt).toContain(
        displacedAnswer,
      );
      expect(
        storedAfterFlush.state?.draftsByThreadKey?.[targetKey]?.threadContexts?.map(
          (record: { contextId: string }) => record.contextId,
        ),
      ).toEqual(
        expect.arrayContaining([ctxStored.contextId, ctxLocal.contextId, ctxDisplaced.contextId]),
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("never leaks a rejected undo's thread context mention into another tab's prompt after reload", async () => {
    for (const mode of ["text-only", "file-and-text"] as const) {
      const sharedStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
      vi.resetModules();
      try {
        const targetRef = scopeThreadRef(
          TEST_ENVIRONMENT_ID,
          ThreadId.make(`rejected-undo-ctx-${mode}`),
        );
        const otherRef = scopeThreadRef(
          TEST_ENVIRONMENT_ID,
          ThreadId.make(`rejected-undo-ctx-other-${mode}`),
        );
        const targetKey = scopedThreadKey(targetRef);
        const otherKey = scopedThreadKey(otherRef);
        const ctxMention = threadContextRecord(
          scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make(`ctx-mention-${mode}`)),
          "Mentioned Thread",
        );
        const mentionRef = formatInlineContextReference(threadContextReference(ctxMention));
        const displacedAnswer = `Displaced with ${mentionRef}`;

        const tabA = await import("./composerDraftStore");
        const {
          moveDraftAttachments: moveA,
          questionAttachmentDraftId: qIdA,
          setQuestionAttachmentsAside: setAsideA,
        } = await import("./questionAttachments");
        const storeA = tabA.useComposerDraftStore.getState();
        const qKey = qIdA(targetRef.environmentId, targetRef.threadId, `req-${mode}`, "q1");
        const qFile = makeFile(`q-ctx-file-${mode}`, "notes.txt");

        storeA.setPrompt(targetRef, "Original prompt");
        if (mode === "file-and-text") {
          storeA.addFiles(qKey, [qFile]);
        }
        await vi.advanceTimersByTimeAsync(1000);

        if (mode === "file-and-text") {
          expect(setAsideA(qKey, targetRef, targetRef)).toEqual([qFile.id]);
        }
        expect(
          storeA.carryDisplacedAnswers(targetRef, [displacedAnswer], {
            threadContexts: [ctxMention],
          }).changed,
        ).toBe(true);
        storeA.setPrompt(otherRef, "Unrelated pending edit");

        // Tab B edits targetRef's prompt (without modifying threadContexts) before Tab A's debounce fires.
        const rawBeforeUndo = JSON.parse(
          sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
        );
        rawBeforeUndo.state.draftsByThreadKey[targetKey].prompt = "Tab B prompt without mention";
        sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawBeforeUndo));

        // Tab A attempts undo and gets "conflict".
        if (mode === "text-only") {
          expect(
            storeA.updatePromptWithoutConflict(targetRef, "Original prompt", {
              removeThreadContextIds: new Set([ctxMention.contextId]),
            }),
          ).toBe("conflict");
        } else {
          expect(
            moveA([targetRef], qKey, new Set([qFile.id]), {
              promptByTarget: [
                {
                  target: targetRef,
                  prompt: "Original prompt",
                  removeThreadContextIds: new Set([ctxMention.contextId]),
                },
              ],
            }),
          ).toBe("conflict");
        }

        // Flush Tab A's debounced timer (which still flushes the unrelated edit on otherRef).
        await vi.advanceTimersByTimeAsync(1000);
        const storedAfterFlush = JSON.parse(
          sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
        );
        expect(storedAfterFlush.state?.draftsByThreadKey?.[targetKey]?.prompt).toBe(
          "Tab B prompt without mention",
        );
        expect(
          storedAfterFlush.state?.draftsByThreadKey?.[targetKey]?.threadContexts,
        ).toBeUndefined();
        expect(storedAfterFlush.state?.draftsByThreadKey?.[otherKey]?.prompt).toBe(
          "Unrelated pending edit",
        );

        // Reload a fresh tab from durable storage: Tab B's prompt must NOT gain the rejected mention.
        vi.resetModules();
        const reloadedTab = await import("./composerDraftStore");
        const reloadedDraft = reloadedTab.useComposerDraftStore
          .getState()
          .getComposerDraft(targetRef);
        expect(reloadedDraft?.prompt).not.toContain(mentionRef);
        expect(reloadedDraft?.prompt).toBe(
          mode === "text-only"
            ? "Tab B prompt without mention"
            : `Tab B prompt without mention ${formatInlineContextReference(fileContextReference(qFile))} `,
        );
        expect(reloadedDraft?.threadContexts).toEqual([]);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }
  });

  it("enforces the merged 100-attachment limit across addFiles and normal syncPersistedAttachments", async () => {
    const sharedStorage = createMemoryStorage();
    let failReads = false;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Read denied", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const filesRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("ordinary-files-cap"));
      const filesKey = scopedThreadKey(filesRef);
      const syncRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("ordinary-sync-cap"));
      const syncKey = scopedThreadKey(syncRef);

      const seedFiles = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
        makeFile(`cap-file-${index}`, `cap-${index}.txt`),
      );
      const seedModule = await import("./composerDraftStore");
      const seedStore = seedModule.useComposerDraftStore.getState();
      seedStore.addFiles(filesRef, seedFiles);
      seedStore.addFiles(syncRef, seedFiles);
      await vi.advanceTimersByTimeAsync(1000);

      // Load Tab A seeing 99 files on each thread.
      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      const storeA = tabA.useComposerDraftStore.getState();

      // 1. addFiles fails closed when durable storage cannot be read.
      failReads = true;
      const readErrorFiles: string[] = [];
      expect(
        storeA.addFiles(filesRef, [makeFile("unreadable-file", "blocked.txt")], {
          onStorageError: (file) => readErrorFiles.push(file.name),
        }),
      ).toEqual({ addedIds: [], committedIds: [] });
      expect(readErrorFiles).toEqual(["blocked.txt"]);
      failReads = false;

      // 2. Another tab fills slot 100 on filesRef: Tab A's addFiles must reject slot 101.
      const rawFiles = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawFiles.state.draftsByThreadKey[filesKey].files.push({
        id: "tab-b-file-100",
        name: "tab-b-100.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      });
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawFiles));

      const capacityRejectedFiles: string[] = [];
      expect(
        storeA.addFiles(filesRef, [makeFile("overflow-file-101", "overflow.txt")], {
          onCapacityExceeded: (file) => capacityRejectedFiles.push(file.name),
        }),
      ).toEqual({ addedIds: [], committedIds: [] });
      expect(capacityRejectedFiles).toEqual(["overflow.txt"]);
      await vi.advanceTimersByTimeAsync(1000);
      const storedFilesAfter = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedFilesAfter.state?.draftsByThreadKey?.[filesKey]?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      );

      // 3. Normal image synchronization (syncPersistedAttachments, as called by ChatComposer)
      // rejects persisting a 101st attachment when another tab fills slot 100 before sync finishes.
      const syncPhotoRecord = {
        id: "normal-sync-photo-101",
        name: "sync-photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,U1lOQw==",
      };
      const [syncPhoto] = tabA.hydrateImagesFromPersisted([syncPhotoRecord]);
      expect(storeA.addImages(syncRef, [syncPhoto!])).toEqual([syncPhotoRecord.id]);

      const rawSync = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawSync.state.draftsByThreadKey[syncKey].files.push({
        id: "tab-b-sync-slot-100",
        name: "tab-b-sync-100.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      });
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawSync));

      expect(await storeA.syncPersistedAttachments(syncRef, [syncPhotoRecord])).toBe("limit");
      await vi.advanceTimersByTimeAsync(1000);
      expect(storeA.getComposerDraft(syncRef)?.persistedAttachments).toEqual([]);
      expect(storeA.getComposerDraft(syncRef)?.nonPersistedImageIds).toEqual([syncPhotoRecord.id]);
      const storedSyncAfter = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      const persistedTotal =
        (storedSyncAfter.state?.draftsByThreadKey?.[syncKey]?.files?.length ?? 0) +
        (storedSyncAfter.state?.draftsByThreadKey?.[syncKey]?.attachments?.length ?? 0);
      expect(persistedTotal).toBe(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
      expect(storedSyncAfter.state?.draftsByThreadKey?.[syncKey]?.attachments ?? []).toEqual([]);
    } finally {
      failReads = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("composerDraftStore file attachments", () => {
  const threadId = ThreadId.make("thread-files");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("persists uploaded file references without including file contents", () => {
    const store = useComposerDraftStore.getState();
    store.addFiles(threadRef, [
      { ...makeFile("file-1"), source: { _tag: "pasted-text" as const } },
    ]);
    store.setFileUpload(threadRef, "file-1", TEST_ENVIRONMENT_ID, "pending-report-pdf");

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const options = persistApi.getOptions();
    const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());

    expect(persisted.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files).toEqual(
      [
        {
          id: "file-1",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 6,
          attachmentId: "pending-report-pdf",
          environmentId: TEST_ENVIRONMENT_ID,
          source: { _tag: "pasted-text" },
        },
      ],
    );

    const hydrated = options.merge(persisted, useComposerDraftStore.getState());
    expect(hydrated.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files).toEqual([
      {
        type: "file",
        id: "file-1",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 6,
        file: null,
        uploadedAttachmentId: "pending-report-pdf",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
        source: { _tag: "pasted-text" },
      },
    ]);
  });

  it("persists a pending file as a needs-reattach marker instead of dropping it", () => {
    const store = useComposerDraftStore.getState();
    store.addFiles(threadRef, [makeFile("file-pending")]);

    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const options = persistApi.getOptions();
    const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());

    expect(persisted.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files).toEqual(
      [
        {
          id: "file-pending",
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 6,
        },
      ],
    );

    const hydrated = options.merge(persisted, useComposerDraftStore.getState());
    const hydratedFiles =
      hydrated.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.files;
    expect(hydratedFiles).toEqual([
      {
        type: "file",
        id: "file-pending",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 6,
        file: null,
      },
    ]);
    expect(hydratedFiles?.every(composerFileNeedsReattach)).toBe(true);
  });

  it("enforces the combined file and image limit across separate updates", () => {
    const store = useComposerDraftStore.getState();
    const images = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
      makeImage({
        id: `image-${index}`,
        name: `image-${index}.png`,
        previewUrl: `blob:image-${index}`,
      }),
    );
    store.addImages(threadRef, images);
    store.addFiles(threadRef, [
      makeFile("file-accepted"),
      { ...makeFile("file-overflow"), name: "other.pdf" },
    ]);
    expect(
      store.addImage(
        threadRef,
        makeImage({ id: "image-overflow", name: "overflow.png", previewUrl: "blob:overflow" }),
      ),
    ).toBe(false);

    const draft = store.getComposerDraft(threadRef);
    expect(draft?.images).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);
    expect(draft?.files.map((file) => file.id)).toEqual(["file-accepted"]);
  });

  it("replaces a needs-reattach marker when the same file is picked again", () => {
    const store = useComposerDraftStore.getState();
    const marker: ComposerFileAttachment = { ...makeFile("file-marker"), file: null };
    store.addFiles(threadRef, [marker]);
    expect(store.getComposerDraft(threadRef)?.files.every(composerFileNeedsReattach)).toBe(true);

    const repicked = makeFile("file-repicked");
    store.addFiles(threadRef, [repicked]);

    const files = store.getComposerDraft(threadRef)?.files;
    expect(files?.map((file) => file.id)).toEqual(["file-repicked"]);
    expect(files?.[0]?.file).not.toBeNull();
    expect(files?.some(composerFileNeedsReattach)).toBe(false);
  });

  it("preserves distinct same-size files on add and transfer unless actual identity matches", () => {
    const store = useComposerDraftStore.getState();
    const versionA: ComposerFileAttachment = {
      type: "file",
      id: "settings-a",
      name: "settings.json",
      mimeType: "application/json",
      sizeBytes: 14,
      file: new File(['{"env":"prod"}'], "settings.json", { type: "application/json" }),
    };
    const versionB: ComposerFileAttachment = {
      type: "file",
      id: "settings-b",
      name: "settings.json",
      mimeType: "application/json",
      sizeBytes: 14,
      file: new File(['{"env":"dev!"}'], "settings.json", { type: "application/json" }),
    };
    const sameIdVersionC: ComposerFileAttachment = {
      type: "file",
      id: "settings-a",
      name: "settings.json",
      mimeType: "application/json",
      sizeBytes: 14,
      file: new File(['{"env":"test"}'], "settings.json", { type: "application/json" }),
    };
    const uploadA: ComposerFileAttachment = {
      type: "file",
      id: "upload-a",
      name: "settings.json",
      mimeType: "application/json",
      sizeBytes: 14,
      file: null,
      uploadedAttachmentId: "att-1",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };
    const uploadB: ComposerFileAttachment = {
      type: "file",
      id: "upload-b",
      name: "settings.json",
      mimeType: "application/json",
      sizeBytes: 14,
      file: null,
      uploadedAttachmentId: "att-2",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };
    const sourceDraft = DraftId.make("same-size-source");

    store.addFiles(threadRef, [versionA, uploadA]);
    store.addFiles(sourceDraft, [versionB, sameIdVersionC, uploadB]);

    const transfer = store.transferAttachments({ from: [sourceDraft], to: threadRef });
    expect(transfer.ok).toBe(true);
    expect(transfer.unmovedAttachments).toEqual([]);
    const movedFiles = store.getComposerDraft(threadRef)?.files ?? [];
    expect(movedFiles).toHaveLength(5);
    expect(movedFiles.map((file) => file.file)).toContain(versionA.file);
    expect(movedFiles.map((file) => file.file)).toContain(versionB.file);
    expect(movedFiles.map((file) => file.file)).toContain(sameIdVersionC.file);
    expect(movedFiles.map((file) => file.uploadedAttachmentId)).toEqual(
      expect.arrayContaining(["att-1", "att-2"]),
    );
    expect(new Set(movedFiles.map((file) => file.id)).size).toBe(5);

    // Repeating the exact same File instance or exact same server upload deduplicates without
    // releasing a surviving server upload.
    const dupSource = DraftId.make("same-identity-source");
    store.addFiles(dupSource, [
      { ...versionA, id: "dup-same-file-ref" },
      { ...uploadA, id: "dup-same-upload" },
    ]);
    const dupTransfer = store.transferAttachments({ from: [dupSource], to: threadRef });
    expect(dupTransfer.ok).toBe(true);
    expect(store.getComposerDraft(threadRef)?.files).toHaveLength(5);
    expect(dupTransfer.unmovedAttachments.map((item) => item.id)).toEqual(["dup-same-file-ref"]);
  });

  it("adds inline context references for files returned from cancelled questions so prompt edits keep them", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const { RuntimeRequestId } = await import("@t3tools/contracts");
      const draftModule = await import("./composerDraftStore");
      const { questionAttachmentDraftId } = await import("./questionAttachments");
      const { makeThreadRequestsResolvedAnnouncer } =
        await import("@t3tools/client-runtime/state/thread-requests");
      const { collectInlineContextIds, formatInlineContextReference } =
        await import("./lib/composerContextReferences");
      const { fileContextReference } = await import("./lib/composerContextRecords");
      const { reconcileAttachmentContextReferences } =
        await import("./components/chat/composerContextUndo");

      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("cancel-file-ref"));
      const req = RuntimeRequestId.make("req-cancel-file-ref");
      const qKey = questionAttachmentDraftId(
        targetRef.environmentId,
        targetRef.threadId,
        req,
        "q1",
      );
      const file = makeFile("returned-file", "notes.txt");
      const store = draftModule.useComposerDraftStore.getState();
      store.addFiles(qKey, [file]);
      await vi.advanceTimersByTimeAsync(1000);

      makeThreadRequestsResolvedAnnouncer(
        targetRef.environmentId,
        targetRef.threadId,
      )([{ id: req, status: "cancelled" }]);

      const draft = store.getComposerDraft(targetRef);
      expect(draft?.files.map((entry) => entry.id)).toEqual([file.id]);
      const expectedRef = formatInlineContextReference(fileContextReference(file));
      expect(draft?.prompt).toContain(expectedRef);

      const editedPrompt = `${draft?.prompt ?? ""} follow up`;
      const reconciled = reconcileAttachmentContextReferences({
        referencedContextIds: new Set(collectInlineContextIds(editedPrompt)),
        files: draft?.files ?? [],
        images: draft?.images ?? [],
        previewAnnotations: draft?.previewAnnotations ?? [],
        retained: {
          files: new Map(),
          previewAnnotations: new Map(),
          restoredQueuedImageIds: new Set(),
        },
      });
      expect(reconciled.filesToRemove).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("composerDraftStore terminal contexts", () => {
  const threadId = ThreadId.make("thread-dedupe");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
  });

  it("keeps two selections of the same terminal rows that hold different text", () => {
    const first = makeTerminalContext({
      id: "ctx-1",
      lineStart: 7,
      lineEnd: 7,
      text: "error: foo",
    });
    const second = makeTerminalContext({
      id: "ctx-2",
      lineStart: 7,
      lineEnd: 7,
      text: "hint: bar",
    });

    const store = useComposerDraftStore.getState();
    expect(store.insertTerminalContext(threadRef, "", first, 0)).toBe(true);
    expect(store.insertTerminalContext(threadRef, "", second, 1)).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.terminalContexts.map((context) => context.text)).toEqual([
      "error: foo",
      "hint: bar",
    ]);
  });

  it("inserts terminal contexts at the requested inline prompt position", () => {
    const first = makeTerminalContext({ id: "ctx-1" });
    const second = makeTerminalContext({
      id: "ctx-2",
      terminalLabel: "Terminal 2",
      lineStart: 9,
      lineEnd: 10,
    });
    const firstInsertion = insertInlineContextReference(
      "alpha beta",
      6,
      terminalContextReference(first),
    );
    const secondInsertion = insertInlineContextReference(
      firstInsertion.prompt,
      0,
      terminalContextReference(second),
    );

    expect(
      useComposerDraftStore
        .getState()
        .insertTerminalContext(threadRef, firstInsertion.prompt, first, 0),
    ).toBe(true);
    expect(
      useComposerDraftStore
        .getState()
        .insertTerminalContext(threadRef, secondInsertion.prompt, second, 0),
    ).toBe(true);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.prompt).toBe(
      `${formatTerminalContextReference(second)} alpha ${formatTerminalContextReference(first)} beta`,
    );
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-2", "ctx-1"]);
  });

  it("sanitizes malformed persisted drafts during merge", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => ReturnType<typeof useComposerDraftStore.getState>;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        draftsByThreadId: {
          [threadId]: {
            prompt: "",
            attachments: "not-an-array",
            terminalContexts: "not-an-array",
            provider: "bogus-provider",
            modelOptions: "not-an-object",
          },
        },
        draftThreadsByThreadId: "not-an-object",
        projectDraftThreadIdByProjectKey: "not-an-object",
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(mergedState.draftsByThreadKey[threadKeyFor(threadId)]).toBeUndefined();
    expect(mergedState.draftThreadsByThreadKey).toEqual({});
    expect(mergedState.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual({});
  });
});

describe("composerDraftStore context persistence", () => {
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("context-persistence"));
  const annotation: PreviewAnnotationPayload = {
    id: "retry-note",
    pageUrl: "http://localhost:3000/checkout",
    pageTitle: "Checkout",
    comment: "Keep the cart after a failed payment",
    elements: [],
    regions: [{ id: "error-region", rect: { x: 10, y: 20, width: 100, height: 50 } }],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: "2026-09-06T10:00:00.000Z",
  };

  beforeEach(resetComposerDraftStore);

  it("preserves snapshots and inline positions through repeated persistence and hydration", () => {
    const terminal = {
      ...makeTerminalContext({ id: "checkout-console" }),
      threadId: threadRef.threadId,
    };
    const store = useComposerDraftStore.getState();
    store.addTerminalContexts(threadRef, [terminal]);
    store.addPreviewAnnotation(threadRef, annotation);
    const terminalLink = formatTerminalContextReference(terminal);
    const prompt = `Inspect ${terminalLink}. Apply [Retry note](t3-context://v1/preview-annotation/preview-annotation_retry-note). Compare ${terminalLink} again.`;
    store.setPrompt(threadRef, prompt);
    let state = useComposerDraftStore.getState();
    const merge = useComposerDraftStore.persist.getOptions().merge!;

    for (let reload = 0; reload < 3; reload++) {
      state = merge(
        JSON.parse(JSON.stringify(partializeComposerDraftStoreState(state))),
        useComposerDraftStore.getInitialState(),
      );
      const draft = state.draftsByThreadKey[scopedThreadKey(threadRef)];
      expect(draft?.prompt).toBe(prompt);
      expect(draft?.terminalContexts).toEqual([terminal]);
      expect(draft?.previewAnnotations).toEqual([annotation]);
    }
  });

  // regression: #35010 typing a draft in one tab erased drafts another tab saved after it loaded
  it("keeps a draft another tab saved after this tab loaded", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const thisTab = await import("./composerDraftStore");
      vi.resetModules();
      const otherTab = await import("./composerDraftStore");
      const betaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("beta-new-thread"));
      const alphaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("alpha-new-thread"));

      otherTab.useComposerDraftStore.getState().setPrompt(betaRef, "beta draft");
      await vi.advanceTimersByTimeAsync(300);
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: COMPOSER_DRAFT_STORAGE_KEY }),
      );
      thisTab.useComposerDraftStore.getState().setPrompt(alphaRef, "alpha draft");
      await vi.advanceTimersByTimeAsync(300);

      const saved = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(saved.state.draftsByThreadKey[scopedThreadKey(betaRef)]?.prompt).toBe("beta draft");
      expect(saved.state.draftsByThreadKey[scopedThreadKey(alphaRef)]?.prompt).toBe("alpha draft");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("does not overwrite another tab's edits when reopening an unchanged saved photo draft", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const originalPersisted = {
        id: "shared-photo",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      const editedPersisted = {
        ...originalPersisted,
        sizeBytes: 8,
        dataUrl: "data:image/png;base64,AgICAgICAg==",
      };
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("multi-tab-photo"));
      const otherRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("multi-tab-other"));
      const seedTab = await import("./composerDraftStore");
      const seedStore = seedTab.useComposerDraftStore.getState();
      seedStore.setPrompt(targetRef, "initial text");
      seedStore.addImages(targetRef, [
        makeImage({ id: originalPersisted.id, name: "photo.png", previewUrl: "blob:v1" }),
      ]);
      await seedStore.syncPersistedAttachments(targetRef, [originalPersisted]);
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      vi.resetModules();
      const tabB = await import("./composerDraftStore");

      const storeA = tabA.useComposerDraftStore.getState();
      const editedFile = new File([new Uint8Array(8).fill(2)], "photo.png", { type: "image/png" });
      expect(
        storeA.replaceImageFile(targetRef, originalPersisted.id, editedFile, {
          persisted: editedPersisted,
        }),
      ).toBe(true);
      storeA.setPrompt(targetRef, "tab A updated text");
      await vi.advanceTimersByTimeAsync(1000);

      // Tab B reopens its unchanged draft and re-syncs its original image bytes, then edits elsewhere.
      const storeB = tabB.useComposerDraftStore.getState();
      await storeB.syncPersistedAttachments(targetRef, [originalPersisted]);
      await vi.advanceTimersByTimeAsync(1000);
      storeB.setPrompt(otherRef, "tab B other thread");
      await vi.advanceTimersByTimeAsync(1000);

      expect(storeB.getComposerDraft(targetRef)?.persistedAttachments).toEqual([originalPersisted]);
      expect(storeB.getComposerDraft(targetRef)?.nonPersistedImageIds).toEqual([
        originalPersisted.id,
      ]);
      const saved = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(saved.state.draftsByThreadKey[scopedThreadKey(targetRef)]?.prompt).toBe(
        "tab A updated text",
      );
      expect(saved.state.draftsByThreadKey[scopedThreadKey(targetRef)]?.attachments).toEqual([
        editedPersisted,
      ]);
      expect(saved.state.draftsByThreadKey[scopedThreadKey(otherRef)]?.prompt).toBe(
        "tab B other thread",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("aborts persistence without overwriting another tab when reading storage throws", async () => {
    const backing = createMemoryStorage();
    let failReads = false;
    let setItemCalls = 0;
    const flakyStorage = {
      getItem: (key: string) => {
        if (failReads) {
          throw new DOMException("Storage read denied", "SecurityError");
        }
        return backing.getItem(key);
      },
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        setItemCalls += 1;
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const tabB = await import("./composerDraftStore");
      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      const alphaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("read-err-alpha"));
      const betaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("read-err-beta"));
      const gammaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("read-err-gamma"));

      tabA.useComposerDraftStore.getState().setPrompt(alphaRef, "tab A draft");
      await vi.advanceTimersByTimeAsync(300);

      failReads = true;
      setItemCalls = 0;
      tabB.useComposerDraftStore.getState().setPrompt(betaRef, "tab B draft");
      await vi.advanceTimersByTimeAsync(300);

      expect(setItemCalls).toBe(0);
      const duringOutage = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(duringOutage.state.draftsByThreadKey[scopedThreadKey(alphaRef)]?.prompt).toBe(
        "tab A draft",
      );
      expect(duringOutage.state.draftsByThreadKey[scopedThreadKey(betaRef)]).toBeUndefined();

      // Once reads recover, the untouched merge baseline preserves both tabs' edits.
      failReads = false;
      tabB.useComposerDraftStore.getState().setPrompt(gammaRef, "tab B retry draft");
      await vi.advanceTimersByTimeAsync(300);

      const recovered = JSON.parse(backing.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(recovered.state.draftsByThreadKey[scopedThreadKey(alphaRef)]?.prompt).toBe(
        "tab A draft",
      );
      expect(recovered.state.draftsByThreadKey[scopedThreadKey(betaRef)]?.prompt).toBe(
        "tab B draft",
      );
      expect(recovered.state.draftsByThreadKey[scopedThreadKey(gammaRef)]?.prompt).toBe(
        "tab B retry draft",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("composerDraftStore thread contexts", () => {
  const threadId = ThreadId.make("thread-with-context");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const attached = threadContextRecord(
    scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("attached-thread")),
    "Fix [login] flow",
  );

  beforeEach(resetComposerDraftStore);

  it("attaches once per thread, appends one chip, and survives persistence", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Compare with");
    store.addThreadContexts(threadRef, [attached]);
    store.addThreadContexts(threadRef, [attached, { ...attached, title: "renamed" }]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.threadContexts).toEqual([attached]);
    expect(attached.label).toBe("Fix login flow");
    expect(draft?.prompt).toBe(
      `Compare with [${attached.label}](t3-context://v1/thread/${attached.contextId}) `,
    );

    const merge = useComposerDraftStore.persist.getOptions().merge!;
    const hydrated = merge(
      JSON.parse(
        JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
      ),
      useComposerDraftStore.getInitialState(),
    );
    expect(hydrated.draftsByThreadKey[scopedThreadKey(threadRef)]?.threadContexts).toEqual([
      attached,
    ]);
    expect(hydrated.draftsByThreadKey[scopedThreadKey(threadRef)]?.prompt).toBe(draft?.prompt);
  });
});

describe("composerDraftStore environment contexts", () => {
  const threadId = ThreadId.make("thread-with-machine");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const vps = environmentContextRecord(EnvironmentId.make("environment-vps"), "Hetzner [vps]");

  beforeEach(resetComposerDraftStore);

  it("mentions a machine once, survives persistence, and sends only its identity", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Run it on");
    store.addEnvironmentContexts(threadRef, [vps]);
    store.addEnvironmentContexts(threadRef, [{ ...vps, label: "renamed" }]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.environmentContexts).toEqual([vps]);
    expect(vps.label).toBe("Hetzner vps");
    expect(draft?.prompt).toBe(
      `Run it on [${vps.label}](t3-context://v1/environment/${vps.contextId}) `,
    );

    const merge = useComposerDraftStore.persist.getOptions().merge!;
    const hydrated = merge(
      JSON.parse(
        JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
      ),
      useComposerDraftStore.getInitialState(),
    );
    const restored = hydrated.draftsByThreadKey[scopedThreadKey(threadRef)];
    expect(restored?.environmentContexts).toEqual([vps]);
    expect(restored?.prompt).toBe(draft?.prompt);

    expect(
      buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        environmentContexts: restored?.environmentContexts ?? [],
      })?.records,
    ).toEqual([
      {
        version: 1,
        kind: "environment",
        contextId: vps.contextId,
        label: "Hetzner vps",
        environmentId: "environment-vps",
      },
    ]);
  });
});

describe("composerDraftStore project draft thread mapping", () => {
  const projectId = ProjectId.make("project-a");
  const otherProjectId = ProjectId.make("project-b");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, otherProjectId);
  const remoteProjectRef = scopeProjectRef(OTHER_TEST_ENVIRONMENT_ID, projectId);
  const threadId = ThreadId.make("thread-a");
  const otherThreadId = ThreadId.make("thread-b");
  const draftId = DraftId.make("draft-a");
  const otherDraftId = DraftId.make("draft-b");
  const localDraftId = DraftId.make("draft-local");
  const remoteDraftId = DraftId.make("draft-remote");

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("clears composer data for one environment without touching another", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, otherThreadId);
    const localQueuedEditDraftId = queuedRunEditDraftId(localThreadRef, "run:local");
    const remoteQueuedEditDraftId = queuedRunEditDraftId(remoteThreadRef, "run:remote");
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, localDraftId, { threadId });
      store.setProjectDraftThreadId(remoteProjectRef, remoteDraftId, {
        threadId: otherThreadId,
      });
      store.setPrompt(localDraftId, "local draft");
      store.setPrompt(remoteDraftId, "remote draft");
      store.addImage(localDraftId, makeImage({ id: "img-local", previewUrl: "blob:local-draft" }));
      store.setPrompt(localThreadRef, "local thread draft");
      store.setPrompt(remoteThreadRef, "remote thread draft");
      store.setPrompt(localQueuedEditDraftId, "local queued edit");
      store.addImage(
        localQueuedEditDraftId,
        makeImage({ id: "img-local-queued", previewUrl: "blob:local-queued-edit" }),
      );
      store.setPrompt(remoteQueuedEditDraftId, "remote queued edit");
      useComposerDraftStore.setState({
        rewindingThreadKeys: new Set([
          threadKeyFor(threadId, TEST_ENVIRONMENT_ID),
          threadKeyFor(otherThreadId, OTHER_TEST_ENVIRONMENT_ID),
        ]),
      });

      clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

      const next = useComposerDraftStore.getState();
      expect([...next.rewindingThreadKeys]).toEqual([
        threadKeyFor(otherThreadId, OTHER_TEST_ENVIRONMENT_ID),
      ]);
      expect(next.getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(next.getDraftThreadByProjectRef(remoteProjectRef)).not.toBeNull();
      expect(next.getComposerDraft(localDraftId)).toBeNull();
      expect(next.getComposerDraft(remoteDraftId)?.prompt).toBe("remote thread draft");
      expect(next.getComposerDraft(localThreadRef)).toBeNull();
      expect(next.getComposerDraft(remoteThreadRef)?.prompt).toBe("remote thread draft");
      expect(next.getComposerDraft(localQueuedEditDraftId)).toBeNull();
      expect(next.getComposerDraft(remoteQueuedEditDraftId)?.prompt).toBe("remote queued edit");
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-draft");
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-queued-edit");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("rotates a failed bootstrap thread id without losing its draft", () => {
    const store = useComposerDraftStore.getState();
    const retryThreadId = ThreadId.make("thread-retry");
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/test",
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      envMode: "worktree",
      startFromOrigin: true,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    store.setPrompt(draftId, "keep this prompt");
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));

    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
      threadId: retryThreadId,
      createdAt: "2026-01-01T00:01:00.000Z",
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      threadId: retryThreadId,
      branch: "feature/test",
      worktreePath: null,
      createdAt: "2026-01-01T00:01:00.000Z",
      envMode: "worktree",
      startFromOrigin: true,
      runtimeMode: "approval-required",
      interactionMode: "plan",
      promotedTo: null,
    });
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "keep this prompt",
    );
  });

  it("keeps invested composer drafts alive unmapped when remapping a project to a new draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "keep me around");

    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)?.threadId).toBe(threadId);
    expect(draftByKey(draftId)?.prompt).toBe("keep me around");
  });

  it("does not clear composer drafts for existing server threads during promotion cleanup", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    store.setPrompt(threadRef, "keep me");

    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));

    expect(useComposerDraftStore.getState().getDraftThread(threadRef)).toBeNull();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep me");
  });

  it("restores a failed draft without changing the fresh draft", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const sentDraft = useComposerDraftStore.getState().getDraftSession(draftId)!;
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));
    const freshId = DraftId.make("fresh-background-draft");
    store.setProjectDraftThreadId(projectRef, freshId, { threadId: ThreadId.make("fresh-thread") });
    store.setPrompt(freshId, "new work");
    store.setDraftThreadContext(draftId, { branch: "retry-base" });
    restoreFailedDraftThread(draftId, sentDraft, ThreadId.make("retry-thread"));
    store.setPrompt(draftId, "retry work");
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toBeNull();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.threadId).toBe(
      "retry-thread",
    );
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.branch).toBe("retry-base");
    expect(draftByKey(freshId)?.prompt).toBe("new work");
    expect(draftByKey(draftId)?.prompt).toBe("retry work");
  });

  it("clears branch and worktree but keeps env mode when remapping a draft to another environment", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: "feature/local-only",
      worktreePath: "/tmp/local-worktree",
      envMode: "worktree",
      startFromOrigin: true,
    });

    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), remoteProjectRef, draftId, {
      threadId,
    });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      projectId,
      branch: null,
      worktreePath: null,
      envMode: "worktree",
      startFromOrigin: true,
    });
  });

  it.each(["setProjectDraftThreadId"] as const)(
    "clears stale upload metadata when retargeting a draft to another environment via %s",
    (method) => {
      const store = useComposerDraftStore.getState();
      const hydratedFile: ComposerFileAttachment = {
        ...makeFile("file-cross-environment"),
        file: null,
        uploadedAttachmentId: "local-environment-upload",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      };
      const retarget = (target: typeof projectRef) => {
        if (method === "setProjectDraftThreadId") {
          store.setProjectDraftThreadId(target, draftId, { threadId });
        } else {
          store.setDraftThreadContext(draftId, { projectRef: target });
        }
      };

      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      store.addFiles(draftId, [hydratedFile]);

      retarget(otherProjectRef);
      expect(store.getComposerDraft(draftId)?.files[0]).toMatchObject({
        uploadedAttachmentId: "local-environment-upload",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      });

      retarget(remoteProjectRef);

      const file = store.getComposerDraft(draftId)?.files[0];
      expect(file).toMatchObject({
        id: hydratedFile.id,
        file: null,
      });
      expect(file?.uploadedAttachmentId).toBeUndefined();
      expect(file?.uploadEnvironmentId).toBeUndefined();
      expect(file && composerFileNeedsReattach(file)).toBe(true);
    },
  );
});

function modelReconciliationHarness(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  initialStatus: EnvironmentShellStatus = "live",
) {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const selectedThreadId = ThreadId.make("another-selected-thread");
  const thread: OrchestrationV2ThreadShell = {
    ...makeThreadProjectionFixture().thread,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
  const initialSnapshot: OrchestrationV2ShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 0,
    projects: [],
    archivedThreads: [],
    threads: [
      { ...thread, id: threadId },
      { ...thread, id: selectedThreadId },
    ],
  };
  const shellStateAtom = Atom.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: Option.some(initialSnapshot),
    status: initialStatus,
  });
  const shellResultAtom = Atom.map(shellStateAtom, AsyncResult.success);
  const snapshotAtom = createEnvironmentSnapshotAtom(() => shellResultAtom)(environmentId);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  // A pick sent to the thread: shown over the durable snapshot until it settles.
  const inFlightPickAtom = Atom.make<ModelSelection | null>(null);
  const visibleSnapshotAtom = Atom.make((get) => {
    const snapshot = get(snapshotAtom);
    const pick = get(inFlightPickAtom);
    if (!snapshot || !pick) return snapshot;
    return {
      ...snapshot,
      threads: snapshot.threads.map((candidate) =>
        candidate.id === threadId ? { ...candidate, modelSelection: pick } : candidate,
      ),
    };
  });
  const pendingThreadIdsAtom = Atom.map(
    inFlightPickAtom,
    (pick): ReadonlySet<ThreadId> => new Set(pick ? [threadId] : []),
  );
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom: () => visibleSnapshotAtom,
    hiddenThreadTagsAtom: () => Atom.make(null),
  });
  const selectedShell = shells.threadShellAtom({ environmentId, threadId: selectedThreadId });
  onTestFinished(registry.mount(selectedShell));
  onTestFinished(
    subscribeComposerDraftModelReconciliation({
      registry,
      threadShellAtom: shells.threadShellAtom,
      threadRefsAtom: shells.threadRefsAtom,
      shellStateAtom: () => shellResultAtom,
      pendingThreadIdsAtom: () => pendingThreadIdsAtom,
    }),
  );
  flush();
  return {
    flush,
    showInFlightPick(pick: ModelSelection | null) {
      registry.set(inFlightPickAtom, pick);
      flush();
    },
    setStatus(status: EnvironmentShellStatus) {
      registry.set(shellStateAtom, { ...registry.get(shellStateAtom), status });
      flush();
    },
    update(changes: Partial<OrchestrationV2ThreadShell>, status?: EnvironmentShellStatus) {
      const state = registry.get(shellStateAtom);
      const snapshot = Option.getOrThrow(state.snapshot);
      registry.set(shellStateAtom, {
        ...state,
        status: status ?? state.status,
        snapshot: Option.some(
          applyShellStreamEvent(snapshot, {
            kind: "thread.updated",
            location: "active",
            sequence: snapshot.snapshotSequence + 1,
            thread: { ...snapshot.threads[0]!, ...changes },
          }),
        ),
      });
      flush();
      expect(registry.get(selectedShell)?.id).toBe(selectedThreadId);
    },
    model: () => registry.get(shells.threadShellAtom({ environmentId, threadId }))!.modelSelection,
  };
}

type PromotionShell = NonNullable<
  Parameters<typeof resolveDraftPromotionNavigationTarget>[0]["serverThread"]
>;

function draftPromotionHarness() {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const threadRefsAtom = Atom.make<ReadonlyArray<ScopedThreadRef>>([]);
  const shellAtoms = new Map<string, Atom.Writable<PromotionShell | null>>();
  const shellAtom = (ref: ScopedThreadRef) => {
    const key = scopedThreadKey(ref);
    let atom = shellAtoms.get(key);
    if (!atom) {
      atom = Atom.make<PromotionShell | null>(null);
      shellAtoms.set(key, atom);
    }
    return atom;
  };
  onTestFinished(
    subscribeDraftThreadPromotion({ registry, threadRefsAtom, threadShellAtom: shellAtom }),
  );
  flush();
  return {
    flush,
    arrive(ref: ScopedThreadRef, shell: PromotionShell | null = null) {
      registry.set(shellAtom(ref), shell);
      registry.set(threadRefsAtom, [...registry.get(threadRefsAtom), ref]);
      flush();
    },
    updateShell(ref: ScopedThreadRef, shell: PromotionShell) {
      registry.set(shellAtom(ref), shell);
      flush();
    },
  };
}

describe("composerDraftStore draft promotion", () => {
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-promotion"));
  const draftId = DraftId.make("draft-promotion");
  const threadId = ThreadId.make("thread-promotion");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const preparingRun = {
    runId: RunId.make("run-promotion"),
    status: "preparing" as const,
    requestedAt: "2026-03-29T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    assistantMessageId: null,
  };

  beforeEach(resetComposerDraftStore);

  it("stays on the draft until the server owns the send", () => {
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: { latestRun: preparingRun, latestUserMessageAt: null },
        backgroundSubmissionPending: false,
      }),
    ).toBeNull();
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: { latestRun: null, latestUserMessageAt: null },
        backgroundSubmissionPending: false,
      }),
    ).toBeNull();
    const persisted = { latestRun: preparingRun, latestUserMessageAt: "2026-03-29T00:00:00.000Z" };
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: persisted,
        backgroundSubmissionPending: false,
      }),
    ).toBe(threadRef);
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: threadRef,
        serverThread: persisted,
        backgroundSubmissionPending: true,
      }),
    ).toBeNull();
  });

  it("marks a draft promoting when its reserved thread arrives, then finalizes into it", async () => {
    const h = draftPromotionHarness();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "typed during setup");
    h.flush();
    expect(store.getDraftSession(draftId)?.promotedTo).toBeNull();

    h.arrive(threadRef, { latestRun: preparingRun, latestUserMessageAt: null });
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toEqual(
      threadRef,
    );

    h.updateShell(threadRef, {
      latestRun: preparingRun,
      latestUserMessageAt: "2026-03-29T00:00:00.000Z",
    });
    await waitForDraftHeroTransition();

    const state = useComposerDraftStore.getState();
    expect(state.getDraftSession(draftId)).toBeNull();
    expect(state.getPromotedDraftRedirect(draftId)).toEqual(threadRef);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("typed during setup");
  });

  it("holds a background submission on its draft until the send settles", async () => {
    const h = draftPromotionHarness();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    beginBackgroundDraftSubmissionByRef(threadRef);
    h.arrive(threadRef, {
      latestRun: preparingRun,
      latestUserMessageAt: "2026-03-29T00:00:00.000Z",
    });
    await waitForDraftHeroTransition();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo).toEqual(
      threadRef,
    );

    clearBackgroundDraftSubmissionByRef(threadRef);
    h.flush();
    await waitForDraftHeroTransition();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
  });

  it("does not finalize a draft whose send failed and was restored", async () => {
    const h = draftPromotionHarness();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const sent = useComposerDraftStore.getState().getDraftSession(draftId)!;
    h.arrive(threadRef, {
      latestRun: { ...preparingRun, status: "failed" as const },
      latestUserMessageAt: null,
    });
    restoreFailedDraftThread(draftId, sent, ThreadId.make("retry-thread"));
    h.flush();
    await waitForDraftHeroTransition();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.threadId).toBe(
      "retry-thread",
    );
  });
});

describe("composerDraftStore modelSelection", () => {
  const threadId = ThreadId.make("thread-model-options");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("retains a pick matching cached state until the live shell confirms it", () => {
    const h = modelReconciliationHarness(TEST_ENVIRONMENT_ID, threadId, "cached");
    const pick = h.model();
    useComposerDraftStore.getState().setModelSelection(threadRef, pick, { explicit: true });
    h.flush();
    const before = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(before?.modelSelectionByProvider[pick.instanceId]).toEqual(pick);

    for (const status of ["empty", "synchronizing", "cached"] as const) {
      h.setStatus(status);
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, model: "remote-model" } }, "live");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.update({ modelSelection: pick }, "synchronizing");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.setStatus("live");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it.each(["consecutive model", "consecutive options", "returning model"] as const)(
    "releases only the latest accepted pick after %s picks",
    (kind) => {
      const store = useComposerDraftStore.getState();
      store.setPrompt(threadRef, "keep this follow-up");
      const select = () => {
        if (kind === "consecutive options") {
          store.setProviderModelOptions(
            threadRef,
            CODEX_DRIVER,
            toSelections({ reasoningEffort: "high" }),
            { instanceId: CODEX_INSTANCE, model: "gpt-5.5" },
          );
        } else {
          store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.5"), {
            explicit: true,
          });
        }
      };
      select();
      const first = draftFor(threadId, TEST_ENVIRONMENT_ID)!.modelSelectionByProvider[
        CODEX_INSTANCE
      ]!;
      if (kind === "returning model") {
        store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"), {
          explicit: true,
        });
      }
      select();
      const latest = draftFor(threadId, TEST_ENVIRONMENT_ID)!;

      store.releaseModelSelection(threadRef, first);
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBe(latest);
      store.releaseModelSelection(threadRef, latest.modelSelectionByProvider[CODEX_INSTANCE]!);
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBeUndefined();
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider).toEqual({});
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep this follow-up");
    },
  );

  it("releases an inactive thread pick only after its queued model becomes durable", () => {
    const store = useComposerDraftStore.getState();
    const pick = modelSelection(CODEX_DRIVER, "gpt-5.5", { fastMode: false });
    store.setPrompt(threadRef, "keep this unsent follow-up");
    store.addImage(threadRef, makeImage({ id: "image", previewUrl: "blob:keep-image" }));
    store.setTerminalContexts(threadRef, [makeTerminalContext({ id: "terminal" })]);
    store.setRuntimeMode(threadRef, "approval-required");
    store.setInteractionMode(threadRef, "plan");
    store.setModelSelection(threadRef, pick, { explicit: true });
    const before = draftFor(threadId, TEST_ENVIRONMENT_ID)!;
    const remoteRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId);
    store.setModelSelection(remoteRef, pick, { explicit: true });
    const remoteBefore = draftFor(threadId, OTHER_TEST_ENVIRONMENT_ID);
    const h = modelReconciliationHarness(TEST_ENVIRONMENT_ID, threadId);

    h.update({ status: "queued" });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    h.update({ status: "running", modelSelection: modelSelection(CODEX_DRIVER, "gpt-5.5") });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual({
      ...before,
      activeProvider: null,
      modelSelectionByProvider: {},
      modelSelectionExplicit: undefined,
    });
    expect(draftFor(threadId, OTHER_TEST_ENVIRONMENT_ID)).toEqual(remoteBefore);

    const remoteModel = DEFAULT_MODEL_BY_PROVIDER[CLAUDE_AGENT_DRIVER]!;
    h.update({ modelSelection: modelSelection(CLAUDE_AGENT_DRIVER, remoteModel) });
    const effective = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: draftFor(threadId, TEST_ENVIRONMENT_ID),
      providers: [
        {
          instanceId: CLAUDE_AGENT_INSTANCE,
          driver: CLAUDE_AGENT_DRIVER,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [{ slug: remoteModel, name: remoteModel, isCustom: false, capabilities: {} }],
          slashCommands: [],
          skills: [],
        },
      ],
      selectedProvider: CLAUDE_AGENT_DRIVER,
      selectedInstanceId: CLAUDE_AGENT_INSTANCE,
      threadModelSelection: h.model(),
      projectModelSelection: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    });
    expect(effective.selectedModel).toBe(remoteModel);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider).toEqual({});
  });

  it("replaces only the targeted provider options on the current model selection", () => {
    const store = useComposerDraftStore.getState();

    store.setModelSelection(
      threadRef,
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );
    store.setStickyModelSelection(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        effort: "max",
        fastMode: true,
      }),
    );

    store.setProviderModelOptions(
      threadRef,
      CLAUDE_AGENT_DRIVER,
      toSelections({ thinking: false }),
      {
        persistSticky: true,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CLAUDE_AGENT_INSTANCE],
    ).toEqual(
      modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6", {
        thinking: false,
      }),
    );
  });

  describe("seeded draft model on a started thread", () => {
    const providers: ReadonlyArray<ServerProvider> = [
      {
        instanceId: CODEX_INSTANCE,
        driver: CODEX_DRIVER,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: ["gpt-5.4", "gpt-5.3-codex"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: {},
        })),
        slashCommands: [],
        skills: [],
      },
    ];
    const threadSelection = modelSelection(CODEX_DRIVER, "gpt-5.3-codex", {
      reasoningEffort: "low",
    });
    const effective = (threadStarted: boolean, baseSelection = threadSelection) => {
      const state = deriveEffectiveComposerModelState({
        draft: useComposerDraftStore.getState().getComposerDraft(threadRef),
        threadStarted,
        providers,
        selectedProvider: CODEX_DRIVER,
        selectedInstanceId: CODEX_INSTANCE,
        threadModelSelection: baseSelection,
        projectModelSelection: null,
        settings: DEFAULT_UNIFIED_SETTINGS,
      });
      return {
        model: state.selectedModel,
        options: state.modelOptions?.[CODEX_INSTANCE] ?? [],
      };
    };

    it("applies the seed only until the thread starts, then only an explicit pick wins", () => {
      const store = useComposerDraftStore.getState();
      store.setModelSelection(
        threadRef,
        modelSelection(CODEX_DRIVER, "gpt-5.4", { reasoningEffort: "high" }),
      );

      expect(effective(false)).toEqual({
        model: "gpt-5.4",
        options: toSelections({ reasoningEffort: "high" }),
      });
      expect(effective(true)).toEqual({
        model: "gpt-5.3-codex",
        options: toSelections({ reasoningEffort: "low" }),
      });

      store.setModelSelection(
        threadRef,
        modelSelection(CODEX_DRIVER, "gpt-5.4", { reasoningEffort: "high" }),
        { explicit: true },
      );
      expect(effective(true)).toEqual({
        model: "gpt-5.4",
        options: toSelections({ reasoningEffort: "high" }),
      });
    });

    it("keeps the thread's model when traits change over a seed", () => {
      const store = useComposerDraftStore.getState();
      store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));
      store.setProviderModelOptions(
        threadRef,
        CODEX_DRIVER,
        toSelections({ reasoningEffort: "high" }),
        { instanceId: CODEX_INSTANCE, model: "gpt-5.3-codex" },
      );

      expect(effective(true)).toEqual({
        model: "gpt-5.3-codex",
        options: toSelections({ reasoningEffort: "high" }),
      });
    });
  });
});

describe("composerDraftStore per-model sticky options", () => {
  const threadId = ThreadId.make("thread-per-model-options");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("remembers sticky options per model and restores them on model switch", () => {
    const store = useComposerDraftStore.getState();

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "xhigh" }),
      { instanceId: CODEX_INSTANCE, model: "gpt-5.3-codex", persistSticky: true },
    );
    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "high" }),
      { instanceId: CODEX_INSTANCE, model: "gpt-5.4", persistSticky: true },
    );

    expect(useComposerDraftStore.getState().stickyOptionsByModelByProvider[CODEX_INSTANCE]).toEqual(
      {
        "gpt-5.3-codex": toSelections({ reasoningEffort: "xhigh" }),
        "gpt-5.4": toSelections({ reasoningEffort: "high" }),
      },
    );
  });
});

describe("composerDraftStore sticky composer settings", () => {
  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("applies sticky activeProvider to new drafts", () => {
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make("thread-sticky-active-provider");
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);

    store.setStickyModelSelection(modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"));
    store.applyStickyState(threadRef);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toMatchObject({
      modelSelectionByProvider: {
        claudeAgent: modelSelection(CLAUDE_AGENT_DRIVER, "claude-opus-4-6"),
      },
      activeProvider: "claudeAgent",
    });
  });
});

describe("composerDraftStore model seed migration", () => {
  const staleDraftId = DraftId.make("draft-legacy-stale-model");
  const explicitDraftId = DraftId.make("draft-legacy-explicit-model");
  const typedDraftId = DraftId.make("draft-legacy-typed-model");
  const staleThreadId = ThreadId.make("thread-legacy-stale-model");
  const explicitThreadId = ThreadId.make("thread-legacy-explicit-model");
  const typedThreadId = ThreadId.make("thread-legacy-typed-model");
  const serverThreadId = ThreadId.make("thread-server-model");
  const serverThreadKey = scopedThreadKey(scopeThreadRef(TEST_ENVIRONMENT_ID, serverThreadId));
  const projectId = ProjectId.make("project-model-migration");
  const logicalProjectKey = `${TEST_ENVIRONMENT_ID}:/tmp/project-model-migration`;

  const draftThread = (threadId: ThreadId) => ({
    threadId,
    environmentId: TEST_ENVIRONMENT_ID,
    projectId,
    logicalProjectKey,
    createdAt: "2026-08-01T00:00:00.000Z",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    envMode: "local",
    startFromOrigin: false,
    promotedTo: null,
  });

  beforeEach(async () => {
    resetComposerDraftStore();
    await useComposerDraftStore.persist.clearStorage();
  });

  afterEach(async () => {
    await useComposerDraftStore.persist.clearStorage();
  });

  it("strips seeded models only from empty draft sessions when upgrading storage", async () => {
    vi.useFakeTimers();
    try {
      const staleSelection = modelSelection(CODEX_DRIVER, "gpt-5.4");
      const stickySelection = modelSelection(CODEX_DRIVER, "gpt-5.6-terra", {
        reasoningEffort: "xhigh",
      });
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 8,
        state: {
          draftsByThreadKey: {
            [staleDraftId]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
              runtimeMode: "approval-required",
            },
            [typedDraftId]: {
              prompt: "keep this prompt",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
            },
            [explicitDraftId]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
              modelSelectionExplicit: true,
            },
            [serverThreadKey]: {
              prompt: "",
              attachments: [],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
            },
          },
          draftThreadsByThreadKey: {
            [staleDraftId]: draftThread(staleThreadId),
            [explicitDraftId]: draftThread(explicitThreadId),
            [typedDraftId]: draftThread(typedThreadId),
          },
          logicalProjectDraftThreadKeyByLogicalProjectKey: {
            [logicalProjectKey]: staleDraftId,
          },
          stickyModelSelectionByProvider: { [CODEX_INSTANCE]: stickySelection },
          stickyActiveProvider: CODEX_INSTANCE,
        },
      } as never);
      await vi.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      expect(draftByKey(staleDraftId)).toMatchObject({
        modelSelectionByProvider: {},
        activeProvider: null,
        runtimeMode: "approval-required",
      });
      expect(draftByKey(typedDraftId)).toMatchObject({
        prompt: "keep this prompt",
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
      });
      expect(draftByKey(explicitDraftId)).toMatchObject({
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
        modelSelectionExplicit: true,
      });
      expect(draftByKey(serverThreadKey)).toMatchObject({
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
      });
      expect(useComposerDraftStore.getState().draftThreadsByThreadKey[staleDraftId]).toMatchObject({
        environmentId: TEST_ENVIRONMENT_ID,
        projectId,
        logicalProjectKey,
      });
      expect(useComposerDraftStore.getState()).toMatchObject({
        stickyModelSelectionByProvider: { [CODEX_INSTANCE]: stickySelection },
        stickyActiveProvider: CODEX_INSTANCE,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

function createMockStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((name: string) => store.get(name) ?? null),
    setItem: vi.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    removeItem: vi.fn((name: string) => {
      store.delete(name);
    }),
  };
}

describe("createDeferredStorage", () => {
  const serialize = vi.fn((value: string) => `s:${value}`);

  beforeEach(() => {
    vi.useFakeTimers();
    serialize.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flush serializes and writes the pending value immediately", () => {
    const base = createMockStorage();
    const storage = createDeferredStorage(base, serialize);

    storage.setItem("key", "v1");
    expect(base.setItem).not.toHaveBeenCalled();

    storage.flush();
    expect(base.setItem).toHaveBeenCalledWith("key", "s:v1");

    vi.advanceTimersByTime(300);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(base.setItem).toHaveBeenCalledTimes(1);
  });

  it("swallows read, serialization, and storage errors during flush and beforeunload", async () => {
    const base = createMockStorage();
    const throwingSerialize = vi.fn(() => {
      throw new Error("serialize failed");
    });
    const storage = createDeferredStorage(base, throwingSerialize);
    storage.setItem("key", "v1");
    expect(() => storage.flush()).not.toThrow();
    expect(throwingSerialize).toHaveBeenCalledTimes(1);

    const targetWindow = new EventTarget();
    const failingGetItem = vi.fn(() => {
      throw new DOMException("Access denied", "SecurityError");
    });
    const restrictedStorage = {
      getItem: failingGetItem,
      setItem: vi.fn(() => {
        throw new DOMException("Access denied", "SecurityError");
      }),
      removeItem: () => undefined,
    };
    vi.stubGlobal("localStorage", restrictedStorage);
    vi.stubGlobal("window", targetWindow);
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      draftModule.useComposerDraftStore
        .getState()
        .setPrompt(scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("restricted")), "hello");
      const getCallsBeforeUnload = failingGetItem.mock.calls.length;
      expect(() => targetWindow.dispatchEvent(new Event("beforeunload"))).not.toThrow();
      expect(failingGetItem.mock.calls.length).toBeGreaterThan(getCallsBeforeUnload);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }

    // Verify beforeunload actually attempts the failing write and swallows QuotaExceededError.
    const quotaWindow = new EventTarget();
    const backing = createMemoryStorage();
    const failingSetItem = vi.fn((_key: string, _value: string) => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      setItem: failingSetItem,
      removeItem: (key: string) => backing.removeItem(key),
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.stubGlobal("window", quotaWindow);
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      draftModule.useComposerDraftStore
        .getState()
        .setPrompt(scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("quota-unload")), "unsaved");
      expect(failingSetItem).not.toHaveBeenCalled();
      expect(() => quotaWindow.dispatchEvent(new Event("beforeunload"))).not.toThrow();
      expect(failingSetItem).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }

    // Throwing window.localStorage getter must not crash module init or falsely report durable saves.
    const restrictedWindow = new EventTarget();
    Object.defineProperty(restrictedWindow, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    });
    vi.stubGlobal("window", restrictedWindow);
    vi.resetModules();
    try {
      const draftModule = await import("./composerDraftStore");
      const store = draftModule.useComposerDraftStore.getState();
      const target = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("throwing-getter"));
      const photo = makeImage({ id: "ephemeral-photo", previewUrl: "blob:ephemeral" });
      const savedPhoto = {
        id: photo.id,
        name: photo.name,
        mimeType: photo.mimeType,
        sizeBytes: photo.sizeBytes,
        dataUrl: "data:image/png;base64,AQEBAQ==",
      };
      store.addImages(target, [photo]);
      await store.syncPersistedAttachments(target, [savedPhoto]);
      expect(store.getComposerDraft(target)?.persistedAttachments).toEqual([]);
      expect(store.getComposerDraft(target)?.nonPersistedImageIds).toEqual([photo.id]);
      expect(
        store.replaceImageFile(
          target,
          photo.id,
          new File([new Uint8Array(8).fill(2)], "edited.png", { type: "image/png" }),
          { persisted: savedPhoto },
        ),
      ).toBe(false);
      expect(() => restrictedWindow.dispatchEvent(new Event("beforeunload"))).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("composerDraftStore inline context references", () => {
  const threadId = ThreadId.make("thread-inline-context");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const reviewComment = {
    id: "rc-1",
    sectionId: "file:a/b.ts",
    sectionTitle: "File comment",
    filePath: "a/b.ts",
    startIndex: 3,
    endIndex: 3,
    rangeLabel: "L4",
    text: "Why?",
    diff: "const x = 1;",
  };
  const reviewLink = "[b.ts L4](t3-context://v1/review-comment/review-comment_rc-1)";

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("appends a link when a review comment is added and strips it on removal", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "look");
    store.addReviewComment(threadRef, reviewComment);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(`look ${reviewLink} `);
    store.addReviewComment(threadRef, { ...reviewComment, text: "edited" });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(`look ${reviewLink} `);
    store.removeReviewComment(threadRef, "rc-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("look");
  });
});

describe("composerDraftStore attachment references", () => {
  const threadId = ThreadId.make("thread-attachment-refs");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const fileLink = "[notes.txt](t3-context://v1/file/file_file-1)";
  const imageLink = "[shot.png](t3-context://v1/image/image_img-1)";

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("strips references when an image or file is removed", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, `see ${imageLink} and ${fileLink} ok`);
    store.addImages(threadRef, [
      makeImage({ id: "img-1", previewUrl: "blob:img-1", name: "shot.png" }),
    ]);
    store.addFiles(threadRef, [
      {
        type: "file",
        id: "file-1",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
        file: null,
        uploadedAttachmentId: "pending-1",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      },
    ]);
    store.removeImage(threadRef, "img-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(`see and ${fileLink} ok`);
    store.removeFile(threadRef, "file-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("see and ok");
  });
});

describe("composerDraftStore checkout pull request", () => {
  const projectId = ProjectId.make("project-checkout");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const threadId = ThreadId.make("thread-checkout");
  const draftId = DraftId.make("draft-checkout");
  const url = "https://github.com/acme/widgets/pull/42";
  const checkout = { url, branch: "feature/pr-42" };

  beforeEach(() => {
    resetComposerDraftStore();
  });

  const store = () => useComposerDraftStore.getState();
  const toLink = () => checkoutPullRequestUrlToLink(store().getDraftSession(draftId));

  function draftOnMain() {
    store().setProjectDraftThreadId(projectRef, draftId, { threadId, branch: "main" });
  }

  // GitActionsControl's live branch sync writes the git status branch onto the draft. The status
  // refresh after a checkout is forked server-side, so the prepare response lands first and the
  // sync replays the stale pre-checkout branch before the fresh status corrects it.
  function liveBranchSync(branch: string) {
    store().setDraftThreadContext(draftId, {
      branch,
      worktreePath: null,
      environmentSelection: "manual",
    });
  }

  it("still links after a local checkout the live branch sync briefly reverts", () => {
    draftOnMain();
    store().setDraftThreadContext(draftId, {
      branch: checkout.branch,
      worktreePath: null,
      envMode: "local",
      checkoutPullRequest: checkout,
    });
    liveBranchSync("main");
    liveBranchSync(checkout.branch);

    expect(toLink()).toBe(url);
  });

  it("does not link once the draft has moved to another branch", () => {
    draftOnMain();
    store().setDraftThreadContext(draftId, {
      branch: checkout.branch,
      checkoutPullRequest: checkout,
    });
    liveBranchSync("main");

    expect(toLink()).toBeNull();
  });
});

describe("composerDraftStore merged limits, quota rollbacks, and concurrent prompt/context merges", () => {
  it("enforces the merged 100-attachment limit on marker-only replacements in addFiles and on replaceImageFile", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const targetRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("marker-and-edit-limit"));
      const seedMod = await import("./composerDraftStore");
      const { questionAttachmentDraftId: qIdSeed } = await import("./questionAttachments");
      const q1 = qIdSeed(targetRef.environmentId, targetRef.threadId, "req-marker-cap", "q1");
      const q2 = qIdSeed(targetRef.environmentId, targetRef.threadId, "req-marker-cap", "q2");

      // 1. Marker-only replacement across two tabs cannot persist a 101st request-wide attachment.
      const marker = {
        type: "file" as const,
        id: "marker-slot-1",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
        file: null,
      };
      const seedQ2Files = Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
        (_, index) => makeFile(`q2-seed-file-${index}`, `q2-${index}.txt`),
      );
      const seedStore = seedMod.useComposerDraftStore.getState();
      seedStore.addFiles(q1, [marker], { capacityScopeTargets: [q1, q2] });
      seedStore.addFiles(q2, seedQ2Files, { capacityScopeTargets: [q1, q2] });
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const tabA = await import("./composerDraftStore");
      vi.resetModules();
      const tabB = await import("./composerDraftStore");
      const storeA = tabA.useComposerDraftStore.getState();
      const storeB = tabB.useComposerDraftStore.getState();

      const repickA = {
        type: "file" as const,
        id: "repick-a",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
        file: new File(["aaaaaaaaaaaa"], "spec.pdf", { type: "application/pdf" }),
      };
      const repickB = {
        type: "file" as const,
        id: "repick-b",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
        file: new File(["bbbbbbbbbbbb"], "spec.pdf", { type: "application/pdf" }),
      };

      expect(storeA.addFiles(q1, [repickA], { capacityScopeTargets: [q1, q2] })).toEqual({
        addedIds: [],
        committedIds: [repickA.id],
      });

      const tabBRejected: string[] = [];
      expect(
        storeB.addFiles(q1, [repickB], {
          capacityScopeTargets: [q1, q2],
          onCapacityExceeded: (file) => tabBRejected.push(file.id),
        }),
      ).toEqual({ addedIds: [], committedIds: [] });
      expect(tabBRejected).toEqual([repickB.id]);

      await vi.advanceTimersByTimeAsync(1000);
      const storedAfterMarkers = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      const requestTotalAfterMarkers =
        (storedAfterMarkers.state.draftsByThreadKey[q1]?.files?.length ?? 0) +
        (storedAfterMarkers.state.draftsByThreadKey[q1]?.attachments?.length ?? 0) +
        (storedAfterMarkers.state.draftsByThreadKey[q2]?.files?.length ?? 0) +
        (storedAfterMarkers.state.draftsByThreadKey[q2]?.attachments?.length ?? 0);
      expect(requestTotalAfterMarkers).toBe(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);

      // 2. replaceImageFile cannot persist attachment 101 after syncPersistedAttachments rejected it.
      const eq1 = qIdSeed(targetRef.environmentId, targetRef.threadId, "req-replace-cap", "q1");
      const eq2 = qIdSeed(targetRef.environmentId, targetRef.threadId, "req-replace-cap", "q2");
      const filler99 = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
        makeFile(`eq1-file-${index}`, `eq1-${index}.txt`),
      );
      vi.resetModules();
      const seedReplace = (await import("./composerDraftStore")).useComposerDraftStore.getState();
      seedReplace.addFiles(eq1, filler99, { capacityScopeTargets: [eq1, eq2] });
      await vi.advanceTimersByTimeAsync(1000);

      vi.resetModules();
      const editTabA = await import("./composerDraftStore");
      const editStoreA = editTabA.useComposerDraftStore.getState();
      const rejectedPhotoRecord = {
        id: "rejected-sync-photo-101",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,UEhPVA==",
      };
      const [rejectedPhoto] = editTabA.hydrateImagesFromPersisted([rejectedPhotoRecord]);
      expect(
        editStoreA.addImages(eq2, [rejectedPhoto!], { capacityScopeTargets: [eq1, eq2] }),
      ).toEqual([rejectedPhotoRecord.id]);

      // Another tab fills slot 100 in eq1 before sync finishes.
      const rawBeforeSync = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawBeforeSync.state.draftsByThreadKey[eq1].files.push({
        id: "eq1-tab-b-slot-100",
        name: "slot-100.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
      });
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawBeforeSync));

      expect(
        await editStoreA.syncPersistedAttachments(eq2, [rejectedPhotoRecord], {
          capacityScopeTargets: [eq1, eq2],
        }),
      ).toBe("limit");

      const editedFile = new File([new Uint8Array([9, 8, 7, 6])], "photo.png", {
        type: "image/png",
      });
      const editedPersisted = {
        ...rejectedPhotoRecord,
        dataUrl: "data:image/png;base64,RURJVA==",
      };
      expect(
        editStoreA.replaceImageFile(eq2, rejectedPhotoRecord.id, editedFile, {
          persisted: editedPersisted,
        }),
      ).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);

      const storedAfterReplace = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      const replaceRequestTotal =
        (storedAfterReplace.state.draftsByThreadKey[eq1]?.files?.length ?? 0) +
        (storedAfterReplace.state.draftsByThreadKey[eq1]?.attachments?.length ?? 0) +
        (storedAfterReplace.state.draftsByThreadKey[eq2]?.files?.length ?? 0) +
        (storedAfterReplace.state.draftsByThreadKey[eq2]?.attachments?.length ?? 0);
      expect(replaceRequestTotal).toBe(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
      expect(storedAfterReplace.state.draftsByThreadKey[eq2]?.attachments ?? []).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("rolls back addFiles and invokes onStorageError when failClosedOnStorageError is true and storage quota fails", async () => {
    const backing = createMemoryStorage();
    let failQuota = false;
    const quotaStorage = {
      getItem: (key: string) => backing.getItem(key),
      removeItem: (key: string) => backing.removeItem(key),
      setItem: (key: string, value: string) => {
        if (failQuota && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.setItem(key, value);
      },
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const ref = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("add-files-quota-fail-closed"));
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();

      failQuota = true;
      const storageErrors: string[] = [];
      const capacityErrors: string[] = [];
      const file = makeFile("quota-file-1", "report.pdf");
      const result = store.addFiles(ref, [file], {
        appendReference: true,
        failClosedOnStorageError: true,
        onStorageError: (rejected) => storageErrors.push(rejected.id),
        onCapacityExceeded: (rejected) => capacityErrors.push(rejected.id),
      });

      expect(result).toEqual({ addedIds: [], committedIds: [] });
      expect(storageErrors).toEqual([file.id]);
      expect(capacityErrors).toEqual([]);
      expect(store.getComposerDraft(ref)?.files ?? []).toEqual([]);
    } finally {
      failQuota = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("preserves restored stash text and unsaved local text across concurrent prompt merges", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const load = async () => {
        vi.resetModules();
        return (await import("./composerDraftStore")).useComposerDraftStore.getState();
      };

      // 1. applyFilePromptDeltasToMergedState preserves restored stash text alongside its file chip and Tab B's prompt.
      const stashRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("concurrent-stash-file"));
      const tabA = await load();
      const tabB = await load();

      tabB.setPrompt(stashRef, "Tab B concurrent prompt");
      await vi.advanceTimersByTimeAsync(400);

      const stashedFile = makeFile("stashed-report-1", "report.txt");
      const stashedChip = formatInlineContextReference(fileContextReference(stashedFile));
      tabA.setPrompt(stashRef, `Restored stash instructions ${stashedChip} `);
      tabA.addFiles(stashRef, [stashedFile], { appendReference: true });
      await vi.advanceTimersByTimeAsync(400);

      const reloadedStash = (await load()).getComposerDraft(stashRef);
      expect(reloadedStash?.prompt).toContain("Tab B concurrent prompt");
      expect(reloadedStash?.prompt).toContain("Restored stash instructions");
      expect(reloadedStash?.prompt).toContain(stashedChip);
      expect(reloadedStash?.files.map((file) => file.id)).toEqual([stashedFile.id]);

      // 2. carryDisplacedAnswers preserves unsaved local text when merging onto a concurrent stored prompt
      // (both when stored changed before carryDisplacedAnswers and when stored changes before debounce flushes).
      const displacedRef = scopeThreadRef(
        TEST_ENVIRONMENT_ID,
        ThreadId.make("concurrent-displaced-local-text"),
      );
      const dispA = await load();
      const dispB = await load();

      dispB.setPrompt(displacedRef, "Tab B saved first");
      await vi.advanceTimersByTimeAsync(400);

      // dispA has unsaved local text (not yet flushed to durable storage) when carryDisplacedAnswers runs.
      dispA.setPrompt(displacedRef, "Unsaved local note");
      const carried = dispA.carryDisplacedAnswers(displacedRef, ["Displaced custom answer"]);
      expect(carried.changed).toBe(true);
      expect(carried.prompt).toContain("Tab B saved first");
      expect(carried.prompt).toContain("Unsaved local note");
      expect(carried.prompt).toContain("Displaced custom answer");

      // Another concurrent edit lands in durable storage before dispA's debounce flushes.
      const dispKey = scopedThreadKey(displacedRef);
      const rawDisp = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawDisp.state.draftsByThreadKey[dispKey].prompt = "Tab B saved second";
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawDisp));
      await vi.advanceTimersByTimeAsync(400);

      const reloadedDisplaced = (await load()).getComposerDraft(displacedRef);
      expect(reloadedDisplaced?.prompt).toContain("Tab B saved second");
      expect(reloadedDisplaced?.prompt).toContain("Unsaved local note");
      expect(reloadedDisplaced?.prompt).toContain("Displaced custom answer");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("keeps the prompt and its thread reference consistent across two tabs", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const ref = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("shared-mention-merge"));
      const ctx = threadContextRecord(
        scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("C")),
        "Thread C",
      );
      const load = async () => {
        vi.resetModules();
        return (await import("./composerDraftStore")).useComposerDraftStore.getState();
      };
      const seed = await load();
      seed.setPrompt(ref, "Look at");
      seed.addThreadContexts(ref, [ctx]);
      await vi.advanceTimersByTimeAsync(400);

      const a = await load();
      const b = await load();
      const prompt = a.getComposerDraft(ref)!.prompt;
      expect(prompt).toContain(ctx.contextId);
      expect(b.getComposerDraft(ref)?.threadContexts).toHaveLength(1);

      b.setThreadContexts(ref, []);
      b.setPrompt(ref, "Look at");
      await vi.advanceTimersByTimeAsync(400);
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: COMPOSER_DRAFT_STORAGE_KEY }),
      );

      a.setPrompt(ref, `${prompt}and compare it`);
      await vi.advanceTimersByTimeAsync(400);

      const reloaded = (await load()).getComposerDraft(ref);
      expect(reloaded?.prompt).toContain("and compare it");
      expect(reloaded?.prompt.includes(ctx.contextId)).toBe(true);
      expect(reloaded?.prompt.includes(ctx.contextId)).toBe(
        reloaded?.threadContexts.some((c) => c.contextId === ctx.contextId),
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("returns storage failure from syncPersistedAttachments and appendPersistedAttachments when stored photo bytes conflict", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const load = async () => {
        vi.resetModules();
        return await import("./composerDraftStore");
      };
      const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("photo-conflict-status"));
      const tabAMod = await load();
      const tabBMod = await load();
      const tabAStore = tabAMod.useComposerDraftStore.getState();
      const tabBStore = tabBMod.useComposerDraftStore.getState();
      const tabBRecord = {
        id: "shared-photo-id",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,VEFCQg==",
      };
      const [tabBPhoto] = tabBMod.hydrateImagesFromPersisted([tabBRecord]);
      tabBStore.addImages(threadRef, [tabBPhoto!]);
      expect(await tabBStore.syncPersistedAttachments(threadRef, [tabBRecord])).toBe("ok");

      const tabARecord = {
        id: "shared-photo-id",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,VEFCQQ==",
      };
      const [tabAPhoto] = tabAMod.hydrateImagesFromPersisted([tabARecord]);
      tabAStore.addImages(threadRef, [tabAPhoto!]);
      expect(
        await tabAStore.appendPersistedAttachments(threadRef, [tabAPhoto!], [tabARecord]),
      ).toBe("storage");
      expect(tabAStore.getComposerDraft(threadRef)?.nonPersistedImageIds).toContain(
        "shared-photo-id",
      );

      // Tab B's stored bytes remain untouched in durable storage.
      const reloaded = (await load()).useComposerDraftStore.getState().getComposerDraft(threadRef);
      expect(reloaded?.persistedAttachments).toEqual([tabBRecord]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("enforces the request-wide 100-attachment limit across sibling questions during deferred persistence", async () => {
    const sharedStorage = createMemoryStorage();
    let failWrites = false;
    const flakyStorage = {
      getItem: (key: string) => sharedStorage.getItem(key),
      setItem: (key: string, value: string) => {
        if (failWrites && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        sharedStorage.setItem(key, value);
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const load = async () => {
        vi.resetModules();
        return (await import("./composerDraftStore")).useComposerDraftStore.getState();
      };
      const threadId = ThreadId.make("question-deferred-cap");
      const requestId = "req-deferred-cap";
      const q1 = questionAttachmentDraftId(TEST_ENVIRONMENT_ID, threadId, requestId, "q1");
      const q2 = questionAttachmentDraftId(TEST_ENVIRONMENT_ID, threadId, requestId, "q2");
      const q3 = questionAttachmentDraftId(TEST_ENVIRONMENT_ID, threadId, requestId, "q3");

      // Seed 99 attachments in q1.
      const seed = await load();
      const seedFiles: ComposerFileAttachment[] = Array.from(
        { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 },
        (_, index) => ({
          type: "file",
          id: `seed-q1-file-${index}`,
          name: `seed-${index}.txt`,
          mimeType: "text/plain",
          sizeBytes: 4,
          file: new File(["seed"], `seed-${index}.txt`, { type: "text/plain" }),
        }),
      );
      seed.addFiles(q1, seedFiles, { capacityScopeTargets: [q1, q2, q3] });
      await vi.advanceTimersByTimeAsync(400);

      const tabA = await load();
      const tabB = await load();

      // Context-import file write in Tab A hits quota and falls back to memory (non-fail-closed).
      failWrites = true;
      const importedFile: ComposerFileAttachment = {
        type: "file",
        id: "tab-a-q2-import",
        name: "imported.txt",
        mimeType: "text/plain",
        sizeBytes: 8,
        file: new File(["imported"], "imported.txt", { type: "text/plain" }),
      };
      const addResult = tabA.addFiles(q2, [importedFile], {
        capacityScopeTargets: [q1, q2, q3],
      });
      expect(addResult.addedIds).toEqual([importedFile.id]);
      expect(tabA.getComposerDraft(q2)?.files.map((f) => f.id)).toEqual([importedFile.id]);

      // Storage recovers and Tab B fills slot 100 in sibling question q3.
      failWrites = false;
      const tabBFile: ComposerFileAttachment = {
        type: "file",
        id: "tab-b-q3-slot-100",
        name: "slot100.txt",
        mimeType: "text/plain",
        sizeBytes: 7,
        file: new File(["slot100"], "slot100.txt", { type: "text/plain" }),
      };
      expect(
        tabB.addFiles(q3, [tabBFile], { capacityScopeTargets: [q1, q2, q3] }).addedIds,
      ).toEqual([tabBFile.id]);

      // Tab A's deferred persistence flushes; total across q1+q2+q3 must never exceed 100.
      await vi.advanceTimersByTimeAsync(1000);
      const persisted = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      const q1Draft = persisted.state.draftsByThreadKey[q1];
      const q2Draft = persisted.state.draftsByThreadKey[q2];
      const q3Draft = persisted.state.draftsByThreadKey[q3];
      const totalPersisted =
        (q1Draft?.attachments?.length ?? 0) +
        (q1Draft?.files?.length ?? 0) +
        (q2Draft?.attachments?.length ?? 0) +
        (q2Draft?.files?.length ?? 0) +
        (q3Draft?.attachments?.length ?? 0) +
        (q3Draft?.files?.length ?? 0);
      expect(totalPersisted).toBe(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
      expect(q1Draft?.files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);
      expect(q3Draft?.files?.map((file: { id: string }) => file.id)).toEqual([tabBFile.id]);
      expect(q2Draft).toBeUndefined();
    } finally {
      failWrites = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("merges environmentContexts and all inline context collections into live state in carryDisplacedAnswers", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const load = async () => {
        vi.resetModules();
        return (await import("./composerDraftStore")).useComposerDraftStore.getState();
      };
      const targetRef = scopeThreadRef(
        TEST_ENVIRONMENT_ID,
        ThreadId.make("carry-displaced-all-contexts"),
      );
      const tabA = await load();
      const tabB = await load();

      const envCtx = environmentContextRecord(EnvironmentId.make("env-remote-vps"), "prod-vps");
      const threadCtx = threadContextRecord(
        scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-ctx-ref")),
        "Referenced thread",
      );
      const reviewComment = {
        id: "rc-concurrent",
        sectionId: "file:src/app.ts",
        sectionTitle: "src/app.ts",
        filePath: "src/app.ts",
        startIndex: 1,
        endIndex: 2,
        rangeLabel: "L2",
        text: "Check edge case",
        diff: "+const ok = true;",
      };
      const previewAnnotation: PreviewAnnotationPayload = {
        id: "ann-concurrent",
        createdAt: "2026-04-01T00:00:00.000Z",
        pageUrl: "https://example.test",
        pageTitle: "Preview",
        comment: "Alignment off",
        elements: [],
        regions: [],
        strokes: [],
        styleChanges: [],
        screenshot: null,
      };
      const terminalContext: TerminalContextDraft = {
        id: "term-concurrent",
        threadId: targetRef.threadId,
        createdAt: "2026-04-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 3,
        text: "error: build failed",
      };

      const envChip = formatInlineContextReference(environmentContextReference(envCtx));
      const threadChip = formatInlineContextReference(threadContextReference(threadCtx));
      const reviewChip = formatInlineContextReference(reviewCommentContextReference(reviewComment));
      const previewChip = formatInlineContextReference(
        previewAnnotationContextReference(previewAnnotation),
      );
      const termChip = formatInlineContextReference(terminalContextReference(terminalContext));

      tabB.setPrompt(
        targetRef,
        `Tab B check ${envChip} ${threadChip} ${reviewChip} ${previewChip} ${termChip}`,
      );
      tabB.addEnvironmentContexts(targetRef, [envCtx], { appendReference: false });
      tabB.addThreadContexts(targetRef, [threadCtx], { appendReference: false });
      tabB.addReviewComment(targetRef, reviewComment, { appendReference: false });
      tabB.addPreviewAnnotation(targetRef, previewAnnotation, { appendReference: false });
      tabB.addTerminalContexts(targetRef, [terminalContext], { appendReference: false });
      await vi.advanceTimersByTimeAsync(400);

      // Tab A immediately carries displaced answers without reloading first.
      const carried = tabA.carryDisplacedAnswers(targetRef, ["Displaced answer"]);
      expect(carried.changed).toBe(true);
      const liveDraft = tabA.getComposerDraft(targetRef);
      expect(liveDraft?.prompt).toContain("Tab B check");
      expect(liveDraft?.prompt).toContain("Displaced answer");
      expect(liveDraft?.environmentContexts).toEqual([envCtx]);
      expect(liveDraft?.threadContexts).toEqual([threadCtx]);
      expect(liveDraft?.reviewComments).toEqual([reviewComment]);
      expect(liveDraft?.previewAnnotations).toEqual([previewAnnotation]);
      expect(liveDraft?.terminalContexts).toEqual([terminalContext]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("rolls back only unchanged newly inserted restore records and keeps Tab B replacements plus post-quota stored prompts intact", async () => {
    const sharedStorage = createMemoryStorage();
    let injectTabBReplacementOnSet = false;
    let failWrites = false;
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("rollback-tab-b-guard"));
    const otherRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("rollback-unrelated"));
    const threadKey = scopedThreadKey(threadRef);
    const tabBPhotoReplacement = {
      id: "shared-restore-photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 4,
      dataUrl: "data:image/png;base64,VEFCQl9ORVc=",
    };
    const tabBFileReplacement = {
      id: "shared-restore-file",
      name: "tab-b-notes.txt",
      mimeType: "text/plain",
      sizeBytes: 11,
      attachmentId: "upload-tab-b-file",
      environmentId: TEST_ENVIRONMENT_ID,
    };
    const flakyStorage = {
      getItem: (key: string) => sharedStorage.getItem(key),
      setItem: (key: string, value: string) => {
        if (failWrites && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        sharedStorage.setItem(key, value);
        if (injectTabBReplacementOnSet && key === COMPOSER_DRAFT_STORAGE_KEY) {
          injectTabBReplacementOnSet = false;
          const parsed = JSON.parse(value);
          const draft = parsed.state.draftsByThreadKey[threadKey];
          draft.attachments = [tabBPhotoReplacement];
          draft.files = draft.files.map((file: { id: string }) =>
            file.id === tabBFileReplacement.id ? tabBFileReplacement : file,
          );
          sharedStorage.setItem(key, JSON.stringify(parsed));
        }
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();

      // 1. Failed restore rollback must preserve Tab B's replacement bytes under the same ID
      // while still removing Tab A's own unchanged newly inserted records.
      const stashedPhotoRecord = {
        id: "shared-restore-photo",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,VEFCQV9PTER=",
      };
      const [stashedPhoto] = mod.hydrateImagesFromPersisted([stashedPhotoRecord]);
      const stashedSharedFile: ComposerFileAttachment = {
        type: "file",
        id: "shared-restore-file",
        name: "tab-a-notes.txt",
        mimeType: "text/plain",
        sizeBytes: 11,
        file: null,
        uploadedAttachmentId: "upload-tab-a-file",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      };
      const stashedExclusiveFile: ComposerFileAttachment = {
        type: "file",
        id: "exclusive-restore-file",
        name: "only-a.txt",
        mimeType: "text/plain",
        sizeBytes: 6,
        file: null,
        uploadedAttachmentId: "upload-only-a",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      };
      injectTabBReplacementOnSet = true;
      const restoreResult = store.commitStashRestore({
        threadRef,
        draftBeforeRestore: undefined,
        localPromptBeforeRestore: "",
        restoredPrompt: "Stashed prompt",
        candidateReplyTo: null,
        stashedFiles: [
          { file: stashedSharedFile, expired: false },
          { file: stashedExclusiveFile, expired: false },
        ],
        stashedImages: [{ image: stashedPhoto!, persisted: stashedPhotoRecord }],
        reservedAttachments: 0,
      });
      expect(restoreResult).toEqual({ status: "storage", writeFailed: false });

      const storedAfterRollback = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterRollback.state.draftsByThreadKey[threadKey]?.attachments).toEqual([
        tabBPhotoReplacement,
      ]);
      expect(storedAfterRollback.state.draftsByThreadKey[threadKey]?.files).toEqual([
        tabBFileReplacement,
      ]);

      // 2. After quota rejection, flushing Tab A's pending deferred text must NOT overwrite
      // Tab B's stored prompt, while keeping rejected undo retryable when storage recovers.
      const undoRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("quota-deferred-undo"));
      const undoKey = scopedThreadKey(undoRef);
      store.setPrompt(undoRef, "Original");
      await vi.advanceTimersByTimeAsync(1000);

      store.carryDisplacedAnswers(undoRef, ["Displaced pending text"]);
      store.setPrompt(otherRef, "Unrelated pending edit");
      failWrites = true;
      expect(store.updatePromptWithoutConflict(undoRef, "Original")).toBe("storage");
      expect(store.getComposerDraft(undoRef)?.prompt).toBe("Original\n\nDisplaced pending text");

      // Quota clears, Tab B saves a newer prompt, and Tab A's deferred timer flushes.
      failWrites = false;
      const rawBeforeFlush = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      rawBeforeFlush.state.draftsByThreadKey[undoKey].prompt = "Tab B newer stored prompt";
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawBeforeFlush));

      await vi.advanceTimersByTimeAsync(1000);
      const storedAfterFlush = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterFlush.state.draftsByThreadKey[undoKey]?.prompt).toBe(
        "Tab B newer stored prompt",
      );
      expect(storedAfterFlush.state.draftsByThreadKey[scopedThreadKey(otherRef)]?.prompt).toBe(
        "Unrelated pending edit",
      );

      // On a clean thread where Tab B did not edit, rejected undo stays retryable once quota clears.
      const retryRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("quota-retry-undo"));
      store.setPrompt(retryRef, "Retry base");
      await vi.advanceTimersByTimeAsync(1000);
      store.carryDisplacedAnswers(retryRef, ["Retry displaced"]);
      store.setPrompt(otherRef, "Second unrelated edit");
      failWrites = true;
      expect(store.updatePromptWithoutConflict(retryRef, "Retry base")).toBe("storage");
      expect(store.getComposerDraft(retryRef)?.prompt).toBe("Retry base\n\nRetry displaced");
      failWrites = false;
      expect(store.updatePromptWithoutConflict(retryRef, "Retry base")).toBe("ok");
      expect(store.getComposerDraft(retryRef)?.prompt).toBe("Retry base");

      // 3. After a commitStashRestore quota failure, flushing Tab A's pending deferred text must NOT
      // overwrite Tab B's stored prompt (even when Tab A's smaller text fits under quota).
      const stashQuotaRef = scopeThreadRef(
        TEST_ENVIRONMENT_ID,
        ThreadId.make("stash-quota-deferred"),
      );
      const stashQuotaKey = scopedThreadKey(stashQuotaRef);
      store.setPrompt(stashQuotaRef, "Tab A pending deferred text");
      const rawForStashQuota = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      rawForStashQuota.state.draftsByThreadKey[stashQuotaKey] = {
        prompt: "Tab B stored prompt",
        attachments: [],
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawForStashQuota));
      failWrites = true;
      const failedStashQuota = store.commitStashRestore({
        threadRef: stashQuotaRef,
        draftBeforeRestore: store.getComposerDraft(stashQuotaRef) ?? undefined,
        localPromptBeforeRestore: "Tab A pending deferred text",
        restoredPrompt: "Large stashed prompt",
        candidateReplyTo: null,
        stashedFiles: [],
        stashedImages: [],
        reservedAttachments: 0,
      });
      expect(failedStashQuota).toEqual({ status: "storage", writeFailed: true });
      failWrites = false;
      await vi.advanceTimersByTimeAsync(1000);
      const storedAfterStashQuotaFlush = JSON.parse(
        sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string,
      );
      expect(storedAfterStashQuotaFlush.state.draftsByThreadKey[stashQuotaKey]?.prompt).toBe(
        "Tab B stored prompt",
      );
    } finally {
      failWrites = false;
      injectTabBReplacementOnSet = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("uses a single storage snapshot before setItem in moveComposerContent and commitStashRestore so Tab B prompts are never lost", async () => {
    const sharedStorage = createMemoryStorage();
    let getCallsBeforeSet = 0;
    let sawSet = false;
    let tracking = false;
    const spiedStorage = {
      getItem: (key: string) => {
        if (tracking && !sawSet && key === COMPOSER_DRAFT_STORAGE_KEY) {
          getCallsBeforeSet += 1;
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => {
        if (tracking && key === COMPOSER_DRAFT_STORAGE_KEY) {
          sawSet = true;
        }
        sharedStorage.setItem(key, value);
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", spiedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();

      // 1. moveComposerContent reads storage at most once before setItem and rejects occupied Tab B prompt.
      const destRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("toctou-move-dest"));
      const destKey = scopedThreadKey(destRef);
      const srcTarget = mod.queuedRunEditDraftId(destRef, "run-toctou");
      store.setPrompt(srcTarget, "Queued edit to move");
      await vi.advanceTimersByTimeAsync(1000);

      // Inject Tab B's prompt after an earlier read (right before moveComposerContent runs).
      expect(mod.countComposerAttachmentsIncludingStored([destRef])).toBe(0);
      const rawForMove = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawForMove.state.draftsByThreadKey[destKey] = {
        prompt: "Tab B injected destination prompt",
        attachments: [],
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawForMove));

      tracking = true;
      getCallsBeforeSet = 0;
      sawSet = false;
      expect(store.moveComposerContent(srcTarget, destRef)).toBe("occupied");
      expect(getCallsBeforeSet).toBe(1);
      expect(sawSet).toBe(false);
      tracking = false;

      const afterMove = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(afterMove.state.draftsByThreadKey[destKey]?.prompt).toBe(
        "Tab B injected destination prompt",
      );
      expect(store.getComposerDraft(srcTarget)?.prompt).toBe("Queued edit to move");

      // 2. commitStashRestore reads storage exactly once before setItem and merges Tab B's prompt.
      const restoreRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("toctou-restore-dest"));
      const restoreKey = scopedThreadKey(restoreRef);
      expect(mod.countComposerAttachmentsIncludingStored([restoreRef])).toBe(0);
      const rawForRestore = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      rawForRestore.state.draftsByThreadKey[restoreKey] = {
        prompt: "Tab B concurrent restore prompt",
        attachments: [],
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(rawForRestore));

      tracking = true;
      getCallsBeforeSet = 0;
      sawSet = false;
      const restoreRes = store.commitStashRestore({
        threadRef: restoreRef,
        draftBeforeRestore: undefined,
        localPromptBeforeRestore: "",
        restoredPrompt: "Restored stash prompt",
        candidateReplyTo: null,
        stashedFiles: [],
        stashedImages: [],
        reservedAttachments: 0,
      });
      tracking = false;
      expect(restoreRes).toEqual({
        status: "ok",
        prompt: "Tab B concurrent restore prompt\n\nRestored stash prompt",
        redundantUploadsToRelease: [],
      });
      expect(getCallsBeforeSet).toBe(1);
      expect(sawSet).toBe(true);
      expect(store.getComposerDraft(restoreRef)?.prompt).toBe(
        "Tab B concurrent restore prompt\n\nRestored stash prompt",
      );
    } finally {
      tracking = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("syncs concurrent Tab B files, photos, prompts, and environmentContexts into live state in commitStashRestore and file-delta merges", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const load = async () => {
        vi.resetModules();
        return await import("./composerDraftStore");
      };
      const tabAMod = await load();
      const tabBMod = await load();
      const tabA = tabAMod.useComposerDraftStore.getState();
      const tabB = tabBMod.useComposerDraftStore.getState();

      // 1. commitStashRestore brings Tab B's concurrent file, photo, prompt, and environmentContexts into live state.
      const restoreRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("live-merge-restore"));
      const tabBFile: ComposerFileAttachment = {
        type: "file",
        id: "tab-b-live-file",
        name: "tab-b.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        file: new File(["tab-b"], "tab-b.txt", { type: "text/plain" }),
        uploadedAttachmentId: "upload-tab-b-live",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      };
      const tabBPhotoRecord = {
        id: "tab-b-live-photo",
        name: "tab-b.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,VEFCQg==",
      };
      const [tabBPhoto] = tabBMod.hydrateImagesFromPersisted([tabBPhotoRecord]);
      const envCtx = environmentContextRecord(EnvironmentId.make("env-tab-b-vps"), "tab-b-vps");
      const envChip = formatInlineContextReference(environmentContextReference(envCtx));
      tabB.setPrompt(restoreRef, `Tab B live prompt ${envChip}`);
      tabB.addEnvironmentContexts(restoreRef, [envCtx], { appendReference: false });
      tabB.addFiles(restoreRef, [tabBFile], { appendReference: true });
      tabB.addImages(restoreRef, [tabBPhoto!]);
      expect(await tabB.syncPersistedAttachments(restoreRef, [tabBPhotoRecord])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      const restoreResult = tabA.commitStashRestore({
        threadRef: restoreRef,
        draftBeforeRestore: undefined,
        localPromptBeforeRestore: "",
        restoredPrompt: "Tab A restored note",
        candidateReplyTo: null,
        stashedFiles: [],
        stashedImages: [],
        reservedAttachments: 0,
      });
      expect(restoreResult.status).toBe("ok");
      const liveRestored = tabA.getComposerDraft(restoreRef);
      expect(liveRestored?.prompt).toContain("Tab B live prompt");
      expect(liveRestored?.prompt).toContain("Tab A restored note");
      expect(liveRestored?.files.map((file) => file.id)).toEqual([tabBFile.id]);
      expect(liveRestored?.images.map((image) => image.id)).toEqual([tabBPhotoRecord.id]);
      expect(liveRestored?.persistedAttachments).toEqual([tabBPhotoRecord]);
      expect(liveRestored?.environmentContexts).toEqual([envCtx]);

      // 2. addFiles (file-delta merge path) brings Tab B's concurrent prompt, file, photo, and environmentContexts into live state.
      const fileDeltaRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("live-merge-delta"));
      const tabBDeltaFile = makeFile("tab-b-delta-file", "b-delta.txt");
      const tabBDeltaPhotoRecord = {
        id: "tab-b-delta-photo",
        name: "b-delta.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,REVMVEE=",
      };
      const [tabBDeltaPhoto] = tabBMod.hydrateImagesFromPersisted([tabBDeltaPhotoRecord]);
      tabB.setPrompt(fileDeltaRef, `Tab B delta prompt ${envChip}`);
      tabB.addEnvironmentContexts(fileDeltaRef, [envCtx], { appendReference: false });
      tabB.addFiles(fileDeltaRef, [tabBDeltaFile], { appendReference: true });
      tabB.addImages(fileDeltaRef, [tabBDeltaPhoto!]);
      expect(await tabB.syncPersistedAttachments(fileDeltaRef, [tabBDeltaPhotoRecord])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      const tabAFile = makeFile("tab-a-delta-file", "a-delta.txt");
      expect(tabA.addFiles(fileDeltaRef, [tabAFile], { appendReference: true }).addedIds).toEqual([
        tabAFile.id,
      ]);
      const liveAfterAddFiles = tabA.getComposerDraft(fileDeltaRef);
      expect(liveAfterAddFiles?.prompt).toContain("Tab B delta prompt");
      expect(liveAfterAddFiles?.prompt).toContain(
        formatInlineContextReference(fileContextReference(tabAFile)),
      );
      expect(liveAfterAddFiles?.files.map((file) => file.id)).toEqual([
        tabBDeltaFile.id,
        tabAFile.id,
      ]);
      expect(liveAfterAddFiles?.images.map((image) => image.id)).toEqual([tabBDeltaPhotoRecord.id]);
      expect(liveAfterAddFiles?.environmentContexts).toEqual([envCtx]);

      // 3. transferAttachments (file-delta merge path) likewise brings Tab B's concurrent prompt,
      // file, photo, and environmentContexts into live state on destination.
      const transferDestRef = scopeThreadRef(
        TEST_ENVIRONMENT_ID,
        ThreadId.make("live-merge-transfer-dest"),
      );
      const transferSrc = tabAMod.DraftId.make("live-merge-transfer-src");
      const tabBTransferFile = makeFile("tab-b-transfer-file", "b-transfer.txt");
      const tabBTransferPhotoRecord = {
        id: "tab-b-transfer-photo",
        name: "b-transfer.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,VFJBTlM=",
      };
      const [tabBTransferPhoto] = tabBMod.hydrateImagesFromPersisted([tabBTransferPhotoRecord]);
      tabB.setPrompt(transferDestRef, `Tab B transfer prompt ${envChip}`);
      tabB.addEnvironmentContexts(transferDestRef, [envCtx], { appendReference: false });
      tabB.addFiles(transferDestRef, [tabBTransferFile], { appendReference: true });
      tabB.addImages(transferDestRef, [tabBTransferPhoto!]);
      expect(await tabB.syncPersistedAttachments(transferDestRef, [tabBTransferPhotoRecord])).toBe(
        "ok",
      );
      await vi.advanceTimersByTimeAsync(400);

      const movedFile = makeFile("tab-a-moved-file", "moved.txt");
      tabA.addFiles(transferSrc, [movedFile]);
      const transferRes = tabA.transferAttachments({ from: [transferSrc], to: transferDestRef });
      expect(transferRes.ok).toBe(true);
      const liveAfterTransfer = tabA.getComposerDraft(transferDestRef);
      expect(liveAfterTransfer?.prompt).toContain("Tab B transfer prompt");
      expect(liveAfterTransfer?.prompt).toContain(
        formatInlineContextReference(fileContextReference(movedFile)),
      );
      expect(liveAfterTransfer?.files.map((file) => file.id)).toEqual([
        tabBTransferFile.id,
        movedFile.id,
      ]);
      expect(liveAfterTransfer?.images.map((image) => image.id)).toEqual([
        tabBTransferPhotoRecord.id,
      ]);
      expect(liveAfterTransfer?.environmentContexts).toEqual([envCtx]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("never deletes pre-existing saved overflow sibling question records when editing an unrelated thread", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const threadId = ThreadId.make("preexisting-overflow-thread");
      const q1 = questionAttachmentDraftId(TEST_ENVIRONMENT_ID, threadId, "req-overflow", "q1");
      const q2 = questionAttachmentDraftId(TEST_ENVIRONMENT_ID, threadId, "req-overflow", "q2");
      const unrelatedRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("unrelated-edit"));
      const savedSiblingPhoto = {
        id: "saved-sibling-photo-101",
        name: "sibling.png",
        mimeType: "image/png",
        sizeBytes: 4,
        dataUrl: "data:image/png;base64,U0lCTElORw==",
      };
      sharedStorage.setItem(
        COMPOSER_DRAFT_STORAGE_KEY,
        JSON.stringify({
          version: 9,
          state: {
            draftsByThreadKey: {
              [q1]: {
                prompt: "",
                attachments: [],
                files: Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
                  id: `saved-q1-file-${index}`,
                  name: `f-${index}.txt`,
                  mimeType: "text/plain",
                  sizeBytes: 1,
                })),
              },
              [q2]: {
                prompt: "",
                attachments: [savedSiblingPhoto],
              },
            },
            draftThreadsByThreadKey: {},
            logicalProjectDraftThreadKeyByLogicalProjectKey: {},
          },
        }),
      );

      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();
      store.setPrompt(unrelatedRef, "Editing an unrelated thread");
      await vi.advanceTimersByTimeAsync(1000);

      const persisted = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(persisted.state.draftsByThreadKey[q1]?.files).toHaveLength(
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      );
      expect(persisted.state.draftsByThreadKey[q2]?.attachments).toEqual([savedSiblingPhoto]);
      expect(persisted.state.draftsByThreadKey[scopedThreadKey(unrelatedRef)]?.prompt).toBe(
        "Editing an unrelated thread",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("prefers an already-durably-saved equivalent photo during deduplication to avoid unnecessary writes and spurious quota failures", async () => {
    const sharedStorage = createMemoryStorage();
    let rejectUnsavedDupId = false;
    const quotaStorage = {
      getItem: (key: string) => sharedStorage.getItem(key),
      setItem: (key: string, value: string) => {
        if (
          rejectUnsavedDupId &&
          key === COMPOSER_DRAFT_STORAGE_KEY &&
          value.includes("unsaved-dup-2")
        ) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        sharedStorage.setItem(key, value);
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();
      const destRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("dedup-prefer-saved"));
      const srcDraft = mod.DraftId.make("dedup-prefer-saved-src");
      const sharedDataUrl = "data:image/png;base64,U0FWRURfRFVQ";
      const savedDestRecord = {
        id: "saved-dup-1",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: 9,
        dataUrl: sharedDataUrl,
      };
      const unsavedDestRecord = {
        id: "unsaved-dup-2",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: 9,
        dataUrl: sharedDataUrl,
      };
      const srcRecord = {
        id: "src-dup-3",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: 9,
        dataUrl: sharedDataUrl,
      };
      const [savedImg, unsavedImg, srcImg] = mod.hydrateImagesFromPersisted([
        savedDestRecord,
        unsavedDestRecord,
        srcRecord,
      ]);

      // Destination holds an already-saved photo followed by a later unsaved equivalent photo.
      store.addImages(destRef, [savedImg!]);
      expect(await store.syncPersistedAttachments(destRef, [savedDestRecord])).toBe("ok");
      store.addImages(destRef, [unsavedImg!], { allowDuplicates: true });
      store.addImages(srcDraft, [srcImg!]);
      expect(await store.syncPersistedAttachments(srcDraft, [srcRecord])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      // Transferring srcImg must deduplicate onto saved-dup-1 (already saved), not unsaved-dup-2.
      rejectUnsavedDupId = true;
      const transfer = store.transferAttachments({ from: [srcDraft], to: destRef });
      expect(transfer.ok).toBe(true);
      expect(store.getComposerDraft(destRef)?.persistedAttachments).toEqual([savedDestRecord]);
      expect(store.getComposerDraft(srcDraft)).toBeNull();

      // Restoring an equivalent stashed photo likewise reuses saved-dup-1 without writing unsaved-dup-2.
      const stashDupRecord = {
        id: "stash-dup-4",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: 9,
        dataUrl: sharedDataUrl,
      };
      const [stashDupImg] = mod.hydrateImagesFromPersisted([stashDupRecord]);
      const restoreDup = store.commitStashRestore({
        threadRef: destRef,
        draftBeforeRestore: store.getComposerDraft(destRef) ?? undefined,
        localPromptBeforeRestore: "",
        restoredPrompt: "Dedup stash",
        candidateReplyTo: null,
        stashedFiles: [],
        stashedImages: [{ image: stashDupImg!, persisted: stashDupRecord }],
        reservedAttachments: 0,
      });
      expect(restoreDup.status).toBe("ok");
      expect(store.getComposerDraft(destRef)?.persistedAttachments).toEqual([savedDestRecord]);
    } finally {
      rejectUnsavedDupId = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("parses queued-run edit draft keys by complete thread identity instead of loose prefix matching", async () => {
    const mod = await import("./composerDraftStore");
    const parentRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-a"));
    const childRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-a:sub"));
    const childKey = mod.queuedRunEditDraftId(childRef, "run:1");
    const parsed = mod.parseQueuedRunEditDraftKey(childKey);
    expect(parsed).toEqual({ threadRef: childRef, runId: "run:1" });
    expect(parsed?.threadRef.threadId).not.toBe(parentRef.threadId);
  });

  it("preserves restored stash prompt, files, photos, contexts, and replyTo even when Tab B cleared the same draft, and fails closed if readback drops intended content", async () => {
    const sharedStorage = createMemoryStorage();
    let dropDraftAfterNextWrite = false;
    let dropDraftOnNextRead = false;
    const storage = {
      getItem: (key: string) => {
        if (dropDraftOnNextRead && key === COMPOSER_DRAFT_STORAGE_KEY) {
          dropDraftOnNextRead = false;
          return JSON.stringify({
            state: {
              draftsByThreadKey: {},
              draftThreadsByThreadKey: {},
              logicalProjectDraftThreadKeyByLogicalProjectKey: {},
            },
            version: 1,
          });
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => {
        sharedStorage.setItem(key, value);
        if (dropDraftAfterNextWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
          dropDraftAfterNextWrite = false;
          dropDraftOnNextRead = true;
        }
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();
      const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("stash-tab-b-clear"));
      const threadKey = scopedThreadKey(threadRef);
      const photoRecord = {
        id: "shared-photo-1",
        name: "shared.png",
        mimeType: "image/png",
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,QUFB",
      };
      const [photoImg] = mod.hydrateImagesFromPersisted([photoRecord]);
      const uploadedFile: ComposerFileAttachment = {
        type: "file",
        id: "shared-file-1",
        name: "shared.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
        file: null,
        uploadedAttachmentId: ChatAttachmentId.make("att-shared-1"),
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      };
      const terminalContext = {
        id: "term-shared-1",
        threadId: threadRef.threadId,
        createdAt: "2026-07-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "output",
      };
      const reply = responseContextRecord({
        citation: {
          version: 1,
          environmentId: TEST_ENVIRONMENT_ID,
          threadId: threadRef.threadId,
          messageId: MessageId.make("msg-shared-1"),
          text: "quoted",
          start: 0,
          end: 6,
          prefix: "",
          suffix: "",
        },
        itemId: TurnItemId.make("item-shared-1"),
        subagents: [],
      });

      // Both tabs start with the exact same draft persisted.
      store.setPrompt(threadRef, "Shared draft");
      store.addFiles(threadRef, [uploadedFile], { appendReference: true });
      store.addImages(threadRef, [photoImg!]);
      store.addTerminalContexts(threadRef, [terminalContext], { appendReference: false });
      store.setReplyTo(threadRef, reply);
      expect(await store.syncPersistedAttachments(threadRef, [photoRecord])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      const draftBeforeRestore = store.getComposerDraft(threadRef)!;
      const promptWithFileRef = draftBeforeRestore.prompt;

      // Tab B stashes the draft and clears it in durable storage.
      const cleared = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      delete cleared.state.draftsByThreadKey[threadKey];
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(cleared));

      // Tab A restores that stash entry: all restored fields must survive the 3-way merge.
      const [restoredImg] = mod.hydrateImagesFromPersisted([photoRecord]);
      const result = store.commitStashRestore({
        threadRef,
        draftBeforeRestore,
        localPromptBeforeRestore: promptWithFileRef,
        restoredPrompt: promptWithFileRef,
        candidateReplyTo: reply,
        restoredContextIds: [toKindScopedComposerContextId("terminal", terminalContext.id)],
        stashedFiles: [{ file: uploadedFile, expired: false }],
        stashedImages: [{ image: restoredImg!, persisted: photoRecord }],
        reservedAttachments: 0,
      });
      expect(result.status).toBe("ok");

      const storedAfter = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(storedAfter.state.draftsByThreadKey[threadKey]?.prompt).toBe(promptWithFileRef);
      expect(storedAfter.state.draftsByThreadKey[threadKey]?.attachments).toEqual([photoRecord]);
      expect(storedAfter.state.draftsByThreadKey[threadKey]?.files).toEqual([
        expect.objectContaining({
          id: uploadedFile.id,
          attachmentId: uploadedFile.uploadedAttachmentId,
        }),
      ]);
      expect(storedAfter.state.draftsByThreadKey[threadKey]?.terminalContexts).toEqual([
        terminalContext,
      ]);
      expect(storedAfter.state.draftsByThreadKey[threadKey]?.replyTo).toEqual(reply);

      // Independent verification: if readback misses restored content, fail closed without returning ok.
      const clearedAgain = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      delete clearedAgain.state.draftsByThreadKey[threadKey];
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(clearedAgain));
      const [restoredImg2] = mod.hydrateImagesFromPersisted([photoRecord]);
      dropDraftAfterNextWrite = true;
      const failedVerify = store.commitStashRestore({
        threadRef,
        draftBeforeRestore: store.getComposerDraft(threadRef) ?? undefined,
        localPromptBeforeRestore: promptWithFileRef,
        restoredPrompt: promptWithFileRef,
        candidateReplyTo: reply,
        restoredContextIds: [toKindScopedComposerContextId("terminal", terminalContext.id)],
        stashedFiles: [{ file: uploadedFile, expired: false }],
        stashedImages: [{ image: restoredImg2!, persisted: photoRecord }],
        reservedAttachments: 0,
      });
      expect(failedVerify).toEqual({ status: "storage", writeFailed: false });
    } finally {
      dropDraftAfterNextWrite = false;
      dropDraftOnNextRead = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("fails closed on same-id files with different uploadIds instead of keeping an expired upload and releasing a valid one", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();
      const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("upload-id-conflict"));
      const expiredExistingFile: ComposerFileAttachment = {
        type: "file",
        id: "same-local-file-id",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        file: null,
        uploadedAttachmentId: ChatAttachmentId.make("att-expired"),
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      };
      const validStashedFile: ComposerFileAttachment = {
        ...expiredExistingFile,
        uploadedAttachmentId: ChatAttachmentId.make("att-valid"),
      };
      store.addFiles(threadRef, [expiredExistingFile]);
      await vi.advanceTimersByTimeAsync(400);

      const draftBefore = store.getComposerDraft(threadRef)!;
      const result = store.commitStashRestore({
        threadRef,
        draftBeforeRestore: draftBefore,
        localPromptBeforeRestore: draftBefore.prompt,
        restoredPrompt: "Restored report",
        candidateReplyTo: null,
        stashedFiles: [{ file: validStashedFile, expired: false }],
        stashedImages: [],
        reservedAttachments: 0,
      });
      expect(result).toEqual({ status: "storage", writeFailed: false });
      expect(store.getComposerDraft(threadRef)?.files).toEqual([expiredExistingFile]);

      // Different local IDs with different uploadIds preserve both files without releasing either.
      const distinctIdStashedFile: ComposerFileAttachment = {
        ...validStashedFile,
        id: "distinct-local-file-id",
      };
      const distinctResult = store.commitStashRestore({
        threadRef,
        draftBeforeRestore: draftBefore,
        localPromptBeforeRestore: draftBefore.prompt,
        restoredPrompt: "Restored distinct report",
        candidateReplyTo: null,
        stashedFiles: [{ file: distinctIdStashedFile, expired: false }],
        stashedImages: [],
        reservedAttachments: 0,
      });
      expect(distinctResult).toMatchObject({ status: "ok", redundantUploadsToRelease: [] });
      expect(
        store.getComposerDraft(threadRef)?.files.map((file) => file.uploadedAttachmentId),
      ).toEqual(["att-expired", "att-valid"]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("moves Tab B's newer queued edit instead of deleting it and rolls back destination cleanly when move verification throws", async () => {
    const sharedStorage = createMemoryStorage();
    let throwNextReadCount = 0;
    const flakyStorage = {
      getItem: (key: string) => {
        if (throwNextReadCount > 0 && key === COMPOSER_DRAFT_STORAGE_KEY) {
          throwNextReadCount -= 1;
          throw new DOMException("Transient read error", "SecurityError");
        }
        return sharedStorage.getItem(key);
      },
      setItem: (key: string, value: string) => sharedStorage.setItem(key, value),
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", flakyStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();

      // 1. Tab A loads "old draft", Tab B saves "newer edit" under the same queued edit key.
      const destRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("move-tab-b-newer"));
      const destKey = scopedThreadKey(destRef);
      const srcKey = mod.queuedRunEditDraftId(destRef, "run-newer");
      store.setPrompt(srcKey, "old draft");
      await vi.advanceTimersByTimeAsync(400);

      const savedNewer = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      const tabBPhoto = {
        id: "tab-b-newer-photo",
        name: "newer.png",
        mimeType: "image/png",
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,QkJC",
      };
      savedNewer.state.draftsByThreadKey[srcKey] = {
        prompt: "newer edit",
        attachments: [tabBPhoto],
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(savedNewer));

      expect(store.moveComposerContent(srcKey, destRef)).toBe("ok");
      expect(store.getComposerDraft(srcKey)).toBeNull();
      expect(store.getComposerDraft(destRef)?.prompt).toBe("newer edit");
      expect(store.getComposerDraft(destRef)?.persistedAttachments).toEqual([tabBPhoto]);
      const afterMove = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(afterMove.state.draftsByThreadKey[srcKey]).toBeUndefined();
      expect(afterMove.state.draftsByThreadKey[destKey]?.prompt).toBe("newer edit");
      expect(afterMove.state.draftsByThreadKey[destKey]?.attachments).toEqual([tabBPhoto]);

      // 2. Throw once during photo verification readback: rollback removes destination copy so retry succeeds.
      const destRef2 = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("move-verify-throw"));
      const destKey2 = scopedThreadKey(destRef2);
      const srcKey2 = mod.queuedRunEditDraftId(destRef2, "run-throw");
      const movePhoto = {
        id: "move-throw-photo",
        name: "throw.png",
        mimeType: "image/png",
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,QUFB",
      };
      const [moveImg] = mod.hydrateImagesFromPersisted([movePhoto]);
      store.setPrompt(srcKey2, "Retryable move");
      store.addImages(srcKey2, [moveImg!]);
      expect(await store.syncPersistedAttachments(srcKey2, [movePhoto])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      // Fail only the verification readback (2nd getItem call: 1st is pre-move snapshot, 2nd is verification, 3rd is rollback read).
      let readCalls = 0;
      const origGet = flakyStorage.getItem;
      flakyStorage.getItem = (key: string) => {
        if (key === COMPOSER_DRAFT_STORAGE_KEY) {
          readCalls += 1;
          if (readCalls === 2) {
            throw new DOMException("Readback threw once", "SecurityError");
          }
        }
        return origGet(key);
      };
      expect(store.moveComposerContent(srcKey2, destRef2)).toBe("storage");
      flakyStorage.getItem = origGet;

      const afterRollback = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(afterRollback.state.draftsByThreadKey[srcKey2]?.prompt).toBe("Retryable move");
      expect(afterRollback.state.draftsByThreadKey[destKey2]).toBeUndefined();

      // Immediate retry must succeed cleanly instead of returning "occupied".
      expect(store.moveComposerContent(srcKey2, destRef2)).toBe("ok");
      expect(store.getComposerDraft(destRef2)?.prompt).toBe("Retryable move");
      expect(store.getComposerDraft(destRef2)?.persistedAttachments).toEqual([movePhoto]);

      // 3. Even if BOTH verification AND rollback fail to read storage, retry still recovers instead of returning "occupied".
      const destRef3 = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("move-double-throw"));
      const srcKey3 = mod.queuedRunEditDraftId(destRef3, "run-double-throw");
      const [moveImg3] = mod.hydrateImagesFromPersisted([movePhoto]);
      store.setPrompt(srcKey3, "Double throw move");
      store.addImages(srcKey3, [moveImg3!]);
      expect(await store.syncPersistedAttachments(srcKey3, [movePhoto])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      let doubleReadCalls = 0;
      flakyStorage.getItem = (key: string) => {
        if (key === COMPOSER_DRAFT_STORAGE_KEY) {
          doubleReadCalls += 1;
          if (doubleReadCalls === 2 || doubleReadCalls === 3) {
            throw new DOMException("Storage unavailable during verify + rollback", "SecurityError");
          }
        }
        return origGet(key);
      };
      expect(store.moveComposerContent(srcKey3, destRef3)).toBe("storage");
      flakyStorage.getItem = origGet;

      expect(store.moveComposerContent(srcKey3, destRef3)).toBe("ok");
      expect(store.getComposerDraft(destRef3)?.prompt).toBe("Double throw move");
      expect(store.getComposerDraft(destRef3)?.persistedAttachments).toEqual([movePhoto]);
    } finally {
      throwNextReadCount = 0;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("rebuilds replaced live photo bytes and drops removed live photos in addFiles, commitStashRestore, transferAttachments, and carryDisplacedAnswers", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();

      const photoA = {
        id: "shared-photo",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,QUFB", // "AAA"
      };
      const photoB = {
        ...photoA,
        dataUrl: "data:image/png;base64,QkJC", // "BBB"
      };
      const photoRemoved = {
        id: "removed-photo",
        name: "gone.png",
        mimeType: "image/png",
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,Q0ND", // "CCC"
      };

      // 1. addFiles: Tab B replaces photoA ("AAA" -> "BBB") and removes photoRemoved.
      const refAddFiles = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("live-sync-add-files"));
      const keyAddFiles = scopedThreadKey(refAddFiles);
      const [imgA1, imgGone1] = mod.hydrateImagesFromPersisted([photoA, photoRemoved]);
      store.addImages(refAddFiles, [imgA1!, imgGone1!]);
      expect(await store.syncPersistedAttachments(refAddFiles, [photoA, photoRemoved])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      const raw1 = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      raw1.state.draftsByThreadKey[keyAddFiles].attachments = [photoB];
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(raw1));

      store.addFiles(refAddFiles, [makeFile("extra-f", "extra.txt")]);
      const draft1 = store.getComposerDraft(refAddFiles)!;
      expect(draft1.images.map((i) => i.id)).toEqual(["shared-photo"]);
      expect(await draft1.images[0]!.file.text()).toBe("BBB");
      expect(draft1.persistedAttachments).toEqual([photoB]);

      // 2. commitStashRestore: Tab B replaces photoA -> photoB and removes photoRemoved.
      const refRestore = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("live-sync-restore"));
      const keyRestore = scopedThreadKey(refRestore);
      const [imgA2, imgGone2] = mod.hydrateImagesFromPersisted([photoA, photoRemoved]);
      store.addImages(refRestore, [imgA2!, imgGone2!]);
      expect(await store.syncPersistedAttachments(refRestore, [photoA, photoRemoved])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      const raw2 = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      raw2.state.draftsByThreadKey[keyRestore].attachments = [photoB];
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(raw2));

      const restoreRes = store.commitStashRestore({
        threadRef: refRestore,
        draftBeforeRestore: store.getComposerDraft(refRestore) ?? undefined,
        localPromptBeforeRestore: "",
        restoredPrompt: "Restored note",
        candidateReplyTo: null,
        stashedFiles: [],
        stashedImages: [],
        reservedAttachments: 0,
      });
      expect(restoreRes.status).toBe("ok");
      const draft2 = store.getComposerDraft(refRestore)!;
      expect(draft2.images.map((i) => i.id)).toEqual(["shared-photo"]);
      expect(await draft2.images[0]!.file.text()).toBe("BBB");

      // 3. transferAttachments: Tab B replaces photoA -> photoB and removes photoRemoved on dest.
      const refTransfer = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("live-sync-transfer"));
      const keyTransfer = scopedThreadKey(refTransfer);
      const srcTransfer = mod.DraftId.make("live-sync-transfer-src");
      const [imgA3, imgGone3] = mod.hydrateImagesFromPersisted([photoA, photoRemoved]);
      store.addImages(refTransfer, [imgA3!, imgGone3!]);
      expect(await store.syncPersistedAttachments(refTransfer, [photoA, photoRemoved])).toBe("ok");
      store.addFiles(srcTransfer, [makeFile("moved-f", "moved.txt")]);
      await vi.advanceTimersByTimeAsync(400);

      const raw3 = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      raw3.state.draftsByThreadKey[keyTransfer].attachments = [photoB];
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(raw3));

      expect(store.transferAttachments({ from: [srcTransfer], to: refTransfer }).ok).toBe(true);
      const draft3 = store.getComposerDraft(refTransfer)!;
      expect(draft3.images.map((i) => i.id)).toEqual(["shared-photo"]);
      expect(await draft3.images[0]!.file.text()).toBe("BBB");

      // 4. carryDisplacedAnswers: Tab B adds a file reference + file record and replaces/adds a photo.
      const refCarry = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("live-sync-carry"));
      const keyCarry = scopedThreadKey(refCarry);
      const [imgA4] = mod.hydrateImagesFromPersisted([photoA]);
      store.setPrompt(refCarry, "Start");
      store.addImages(refCarry, [imgA4!]);
      expect(await store.syncPersistedAttachments(refCarry, [photoA])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      const raw4 = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      const tabBFile = {
        id: "tab-b-carried-file",
        name: "spec.md",
        mimeType: "text/markdown",
        sizeBytes: 10,
        attachmentId: ChatAttachmentId.make("att-tab-b-file"),
        environmentId: TEST_ENVIRONMENT_ID,
      };
      const tabBAddedPhoto = {
        id: "tab-b-added-photo",
        name: "added.png",
        mimeType: "image/png",
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,RERE", // "DDD"
      };
      raw4.state.draftsByThreadKey[keyCarry] = {
        prompt: "Start [spec.md](t3-context://v1/file/tab-b-carried-file)",
        attachments: [photoB, tabBAddedPhoto],
        files: [tabBFile],
      };
      sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(raw4));

      const carried = store.carryDisplacedAnswers(refCarry, ["Displaced answer"]);
      expect(carried.changed).toBe(true);
      const draft4 = store.getComposerDraft(refCarry)!;
      expect(draft4.files.map((f) => f.id)).toEqual(["tab-b-carried-file"]);
      expect(draft4.files[0]?.uploadedAttachmentId).toBe(tabBFile.attachmentId);
      expect(draft4.images.map((i) => i.id)).toEqual(["shared-photo", "tab-b-added-photo"]);
      expect(await draft4.images[0]!.file.text()).toBe("BBB");
      expect(await draft4.images[1]!.file.text()).toBe("DDD");
      expect(draft4.persistedAttachments).toEqual([photoB, tabBAddedPhoto]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("never truncates another tab's replacement prompt that happens to end with the restored text during rollback", async () => {
    const sharedStorage = createMemoryStorage();
    let interceptWrite = false;
    let onIntercept: (() => void) | null = null;
    const racingStorage = {
      getItem: (key: string) => sharedStorage.getItem(key),
      setItem: (key: string, value: string) => {
        sharedStorage.setItem(key, value);
        if (interceptWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
          interceptWrite = false;
          onIntercept?.();
        }
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", racingStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();
      const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("rollback-exact-prompt"));
      const threadKey = scopedThreadKey(threadRef);
      store.setPrompt(threadRef, "Existing");
      await vi.advanceTimersByTimeAsync(400);

      // Before verification reads back, Tab B replaces the prompt with a sentence ending in "restored".
      onIntercept = () => {
        const current = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
        current.state.draftsByThreadKey[threadKey].prompt = "Tab B wants this restored";
        sharedStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(current));
      };
      interceptWrite = true;

      const res = store.commitStashRestore({
        threadRef,
        draftBeforeRestore: store.getComposerDraft(threadRef) ?? undefined,
        localPromptBeforeRestore: "Existing",
        restoredPrompt: "restored",
        candidateReplyTo: null,
        stashedFiles: [],
        stashedImages: [],
        reservedAttachments: 0,
      });
      expect(res).toEqual({ status: "storage", writeFailed: false });

      const afterRollback = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(afterRollback.state.draftsByThreadKey[threadKey]?.prompt).toBe(
        "Tab B wants this restored",
      );
    } finally {
      interceptWrite = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("prefers an already-durably-saved equivalent photo over an unsaved same-ID photo candidate", async () => {
    const sharedStorage = createMemoryStorage();
    let rejectSameIdWrite = false;
    const destRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("prefer-saved-over-same-id"));
    const destKey = scopedThreadKey(destRef);
    const quotaStorage = {
      getItem: (key: string) => sharedStorage.getItem(key),
      setItem: (key: string, value: string) => {
        if (rejectSameIdWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
          const parsed = JSON.parse(value) as {
            state?: { draftsByThreadKey?: Record<string, { attachments?: Array<{ id: string }> }> };
          };
          if (
            parsed.state?.draftsByThreadKey?.[destKey]?.attachments?.some(
              (a) => a.id === "unsaved-same-id",
            )
          ) {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          }
        }
        sharedStorage.setItem(key, value);
      },
      removeItem: (key: string) => sharedStorage.removeItem(key),
    };
    vi.stubGlobal("localStorage", quotaStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const mod = await import("./composerDraftStore");
      const store = mod.useComposerDraftStore.getState();
      const srcDraft = mod.DraftId.make("prefer-saved-src");
      const dataUrl = "data:image/png;base64,U0FWRURfU0FNRQ==";
      const savedEquivalent = {
        id: "already-saved-id",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: 10,
        dataUrl,
      };
      const unsavedSameId = {
        id: "unsaved-same-id",
        name: "same.png",
        mimeType: "image/png",
        sizeBytes: 10,
        dataUrl,
      };
      const [savedImg, unsavedSameImg, stashSameImg, transferSameImg] =
        mod.hydrateImagesFromPersisted([
          savedEquivalent,
          unsavedSameId,
          unsavedSameId,
          unsavedSameId,
        ]);

      store.addImages(destRef, [savedImg!]);
      expect(await store.syncPersistedAttachments(destRef, [savedEquivalent])).toBe("ok");
      store.addImages(destRef, [unsavedSameImg!], { allowDuplicates: true });
      store.addImages(srcDraft, [transferSameImg!]);
      expect(await store.syncPersistedAttachments(srcDraft, [unsavedSameId])).toBe("ok");
      await vi.advanceTimersByTimeAsync(400);

      rejectSameIdWrite = true;
      // 1. commitStashRestore prefers already-saved-id instead of trying to persist unsaved-same-id.
      const restoreRes = store.commitStashRestore({
        threadRef: destRef,
        draftBeforeRestore: store.getComposerDraft(destRef) ?? undefined,
        localPromptBeforeRestore: "",
        restoredPrompt: "Prefer saved",
        candidateReplyTo: null,
        stashedFiles: [],
        stashedImages: [{ image: stashSameImg!, persisted: unsavedSameId }],
        reservedAttachments: 0,
      });
      expect(restoreRes.status).toBe("ok");
      expect(store.getComposerDraft(destRef)?.persistedAttachments).toEqual([savedEquivalent]);

      // 2. transferAttachments (planDraftImageAdditions) likewise prefers already-saved-id.
      const transferRes = store.transferAttachments({ from: [srcDraft], to: destRef });
      expect(transferRes.ok).toBe(true);
      expect(store.getComposerDraft(destRef)?.persistedAttachments).toEqual([savedEquivalent]);
      expect(store.getComposerDraft(srcDraft)).toBeNull();
    } finally {
      rejectSameIdWrite = false;
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
