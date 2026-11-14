import { PrimaryConnectionTarget } from "@t2code/client-runtime/connection";
import { createEnvironmentThreadShellAtoms } from "@t2code/client-runtime/state/threads";
import { applyShellStreamEvent, createEnvironmentSnapshotAtom, EMPTY_SHELL_STATE, type EnvironmentShellState, type EnvironmentShellStatus, type EnvironmentThreadShell } from "@t2code/client-runtime/state/shell";
import { makeThreadProjectionFixture } from "./test-fixtures";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { scopedProjectKey, scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@t2code/client-runtime/environment";
import { DEFAULT_UNIFIED_SETTINGS } from "@t2code/contracts/settings";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t2code/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import type { PreviewAnnotationPayload } from "@t2code/contracts/ipc";
import { DEFAULT_MODEL_BY_PROVIDER, type ProviderOptionSelection } from "@t2code/contracts/model";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import type { OrchestrationV2ThreadShell, OrchestrationV2ShellSnapshot } from "@t2code/contracts/orchestrationV2";
import { defaultInstanceIdForDriver, ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { ServerProvider } from "@t2code/contracts/server";
import { DEFAULT_MODEL } from "@t2code/contracts";
import { createModelSelection } from "@t2code/shared/model";

const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CODEX_SECONDARY_INSTANCE = ProviderInstanceId.make("codex_secondary");
const CLAUDE_AGENT_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CURSOR_INSTANCE = ProviderInstanceId.make("cursor");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");

type ProviderOptionSelectionBag = ReadonlyArray<ProviderOptionSelection>;
type ProviderOptionSelectionsByProvider = Partial<Record<string, ProviderOptionSelectionBag>>;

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

function selectionsByProvider(
  options: Partial<Record<ProviderDriverKind, Record<string, string | boolean | undefined>>>,
): ProviderOptionSelectionsByProvider {
  const result: ProviderOptionSelectionsByProvider = {};
  for (const [provider, bag] of Object.entries(options) as Array<
    [ProviderDriverKind, Record<string, string | boolean | undefined>]
  >) {
    result[provider] = toSelections(bag);
  }
  return result;
}
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { clearAllComposerDraftHistory, getOrCreateComposerDraftPayloads } from "@t2code/client-runtime/composer-editor/draft-history-cache";
import { createMemoryStorage } from "./lib/storage";

import { COMPOSER_DRAFT_STORAGE_KEY, subscribeComposerDraftModelReconciliation, deriveEffectiveComposerModelState, checkoutPullRequestUrlToLink, clearComposerDraftsEnvironment, composerTargetKey, beginBackgroundDraftSubmissionByRef, clearBackgroundDraftSubmissionByRef, markPromotedDraftThreadByRef, resolveDraftPromotionNavigationTarget, restoreFailedDraftThread, subscribeDraftThreadPromotion, subscribeMovedComposerDrafts, type ComposerFileAttachment, type ComposerImageAttachment, composerFileNeedsReattach, hydrateImagesFromPersisted, partializeComposerDraftStoreState, useComposerDraftStore, DraftId, finalizePromotedDraftThreadByRef } from "./composerDraftStore";
import { waitForDraftHeroTransition } from "./components/chat/draftHeroTransition";
import { insertInlineContextReference } from "@t2code/client-runtime/composer-editor/inline-context-references";
import { buildMessageContext, terminalContextReference } from "./lib/composerContextRecords";
import { environmentContextRecord, threadContextRecord } from "@t2code/shared/composerContextReferences";
import { copiedComposerAttachmentFile, rememberCopiedComposerAttachments } from "./lib/copiedComposerAttachments";
import { formatTerminalContextReference, type TerminalContextDraft } from "./lib/terminalContext";
import { createDeferredStorage } from "./lib/storage";
import { questionAttachmentDraftId } from "./questionAttachments";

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

function makeFile(id: string): ComposerFileAttachment {
  const file = new File(["report"], "report.pdf", { type: "application/pdf" });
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

function providerModelOptions(
  options: Partial<Record<string, Record<string, string | boolean | undefined>>>,
): ProviderOptionSelectionsByProvider {
  return selectionsByProvider(options);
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

  it("restores images with matching metadata without replacing unsent bytes", () => {
    const store = useComposerDraftStore.getState();
    const unsent = makeImage({ id: "unsent", previewUrl: "blob:unsent" });
    const restored = {
      ...unsent,
      id: "restored",
      previewUrl: "blob:restored",
      file: new File([new Uint8Array(unsent.sizeBytes).fill(2)], unsent.name, {
        type: unsent.mimeType,
        lastModified: unsent.file.lastModified,
      }),
    };
    store.addImages(threadRef, [unsent]);
    store.addImages(threadRef, [restored, restored], { allowDuplicates: true });

    const images = store.getComposerDraft(threadRef)?.images;
    expect(images?.map((image) => image.id)).toEqual(["unsent", "restored"]);
    expect(images?.[0]?.file).toBe(unsent.file);
    expect(images?.[1]?.file).toBe(restored.file);
    expect(revokeSpy).not.toHaveBeenCalled();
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

  it("replaces an edited image in place and keeps its last save on disk when moved", () => {
    const store = useComposerDraftStore.getState();
    const first = makeImage({ id: "first", previewUrl: "blob:first" });
    const second = makeImage({ id: "second", previewUrl: "blob:second", sizeBytes: 6 });
    const threadKey = queuedRunEditDraftId(threadRef, "run:edit");
    store.addImages(threadKey, [first, second]);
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

    const saved = partializeComposerDraftStoreState(useComposerDraftStore.getState());
    expect(store.replaceImageFile(threadKey, "second", edited)).toBe(true);
    store.moveComposerContent(threadKey, threadRef);

    const draft = store.getComposerDraft(threadRef);
    expect(draft?.images.map((image) => image.id)).toEqual(["first", "second"]);
    expect(draft?.images[1]).toMatchObject({ file: edited, sizeBytes: 12 });
    expect(draft?.images[1]?.previewUrl).not.toBe("blob:second");
    expect(draft?.persistedAttachments.map((attachment) => attachment.id)).toEqual(["first"]);
    const moved = partializeComposerDraftStoreState(useComposerDraftStore.getState(), saved);
    expect(moved.draftsByThreadKey[threadKey]).toBeUndefined();
    expect(moved.draftsByThreadKey[scopedThreadKey(threadRef)]?.attachments).toEqual(
      saved.draftsByThreadKey[threadKey]?.attachments,
    );
    expect(revokeSpy).toHaveBeenCalledWith("blob:second");
    expect(store.replaceImageFile(threadRef, "missing", edited)).toBe(false);
  });
});

describe("composerDraftStore copied attachments", () => {
  beforeEach(resetComposerDraftStore);
  afterEach(() => {
    rememberCopiedComposerAttachments(TEST_ENVIRONMENT_ID, new Map());
    resetComposerDraftStore();
    vi.restoreAllMocks();
  });

  it("keeps unsent image and file bytes usable in another draft after source removal", async () => {
    const source = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("copy-source"));
    const target = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("copy-target"));
    const image = makeImage({ id: "uploading-image", previewUrl: "blob:source" });
    const file = makeFile("uploading-file");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const store = useComposerDraftStore.getState();
    store.addImages(source, [image]);
    store.addFiles(source, [file]);
    rememberCopiedComposerAttachments(
      TEST_ENVIRONMENT_ID,
      new Map([
        [image.id, image.file],
        [file.id, file.file!],
      ]),
    );

    store.removeImage(source, image.id);
    store.clearComposerContent(source);
    expect(store.getComposerDraft(source)).toBeNull();
    expect(revoke).toHaveBeenCalledWith(image.previewUrl);

    const copiedImage = copiedComposerAttachmentFile(TEST_ENVIRONMENT_ID, image.id);
    const copiedFile = copiedComposerAttachmentFile(TEST_ENVIRONMENT_ID, file.id);
    expect(copiedImage).toBe(image.file);
    expect(copiedFile).toBe(file.file);
    store.addImages(target, [{ ...image, file: copiedImage!, previewUrl: "blob:target" }]);
    store.addFiles(target, [{ ...file, file: copiedFile! }]);
    const draft = store.getComposerDraft(target)!;
    expect([...new Uint8Array(await draft.images[0]!.file.arrayBuffer())]).toEqual([1, 1, 1, 1]);
    expect(await draft.files[0]!.file!.text()).toBe("report");
  });

  it("does not reuse bytes from another environment or a superseded clipboard copy", () => {
    const first = makeImage({ id: "first", previewUrl: "blob:first" });
    const second = makeFile("second");
    rememberCopiedComposerAttachments(TEST_ENVIRONMENT_ID, new Map([[first.id, first.file]]));
    expect(copiedComposerAttachmentFile(OTHER_TEST_ENVIRONMENT_ID, first.id)).toBeUndefined();

    rememberCopiedComposerAttachments(TEST_ENVIRONMENT_ID, new Map([[second.id, second.file!]]));
    expect(copiedComposerAttachmentFile(TEST_ENVIRONMENT_ID, first.id)).toBeUndefined();
    expect(copiedComposerAttachmentFile(TEST_ENVIRONMENT_ID, second.id)).toBe(second.file);

    rememberCopiedComposerAttachments(TEST_ENVIRONMENT_ID, new Map());
    expect(copiedComposerAttachmentFile(TEST_ENVIRONMENT_ID, second.id)).toBeUndefined();
  });
});

describe("composerDraftStore unsent draft marker", () => {
  const threadId = ThreadId.make("thread-unsent-marker");

  beforeEach(() => {
    resetComposerDraftStore();
  });

  // regression: #11338 rewind locks are session-only and must not survive a reload
  it("does not persist active rewind locks", () => {
    const threadKey = threadKeyFor(threadId, TEST_ENVIRONMENT_ID);
    useComposerDraftStore.setState({ rewindingThreadKeys: new Set([threadKey]) });

    expect(useComposerDraftStore.getState().rewindingThreadKeys.has(threadKey)).toBe(true);
    expect(partializeComposerDraftStoreState(useComposerDraftStore.getState())).not.toHaveProperty(
      "rewindingThreadKeys",
    );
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

  it("marks only the matching byte-less upload as missing", () => {
    const store = useComposerDraftStore.getState();
    const hydrated: ComposerFileAttachment = {
      ...makeFile("file-hydrated"),
      file: null,
      uploadedAttachmentId: "pending-old",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };
    const local: ComposerFileAttachment = {
      ...makeFile("file-local"),
      name: "local.txt",
      mimeType: "text/plain",
    };
    store.addFiles(threadRef, [hydrated, local]);
    store.setFileUpload(threadRef, hydrated.id, TEST_ENVIRONMENT_ID, "pending-new");
    store.setFileUpload(threadRef, local.id, TEST_ENVIRONMENT_ID, "pending-local");

    expect(
      store.markFileUploadMissing(threadRef, hydrated.id, OTHER_TEST_ENVIRONMENT_ID, "pending-new"),
    ).toBe(false);
    expect(
      store.markFileUploadMissing(threadRef, hydrated.id, TEST_ENVIRONMENT_ID, "pending-old"),
    ).toBe(false);
    expect(
      store.markFileUploadMissing(threadRef, local.id, TEST_ENVIRONMENT_ID, "pending-local"),
    ).toBe(false);

    expect(store.getComposerDraft(threadRef)?.files).toMatchObject([
      {
        id: hydrated.id,
        uploadedAttachmentId: "pending-new",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      },
      {
        id: local.id,
        file: local.file,
        uploadedAttachmentId: "pending-local",
        uploadEnvironmentId: TEST_ENVIRONMENT_ID,
      },
    ]);

    expect(
      store.markFileUploadMissing(threadRef, hydrated.id, TEST_ENVIRONMENT_ID, "pending-new"),
    ).toBe(true);
    const marker = store.getComposerDraft(threadRef)?.files[0];
    expect(marker && composerFileNeedsReattach(marker)).toBe(true);
    expect(marker?.uploadedAttachmentId).toBeUndefined();
    expect(marker?.uploadEnvironmentId).toBeUndefined();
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

  it("reattaches a DNG with an older generic-MIME marker at attachment capacity", () => {
    const store = useComposerDraftStore.getState();
    const file = new File(["raw"], "photo.DNG", { type: "image/x-adobe-dng" });
    const marker: ComposerFileAttachment = {
      type: "file",
      id: "dng-marker",
      name: file.name,
      mimeType: "application/octet-stream",
      sizeBytes: file.size,
      file: null,
    };
    store.addFiles(threadRef, [marker]);
    store.addImages(
      threadRef,
      Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
        makeImage({
          id: `image-${index}`,
          name: `image-${index}.png`,
          previewUrl: `blob:image-${index}`,
        }),
      ),
    );

    const repicked: ComposerFileAttachment = {
      ...marker,
      id: "dng-repicked",
      mimeType: file.type,
      file,
    };
    store.addFiles(threadRef, [repicked]);

    const files = store.getComposerDraft(threadRef)?.files;
    expect(files).toEqual([repicked]);
    expect(files?.some(composerFileNeedsReattach)).toBe(false);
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

  it("deduplicates identical terminal contexts by selection signature", () => {
    const first = makeTerminalContext({ id: "ctx-1" });
    const duplicate = makeTerminalContext({ id: "ctx-2" });

    useComposerDraftStore.getState().addTerminalContexts(threadRef, [first, duplicate]);

    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-1"]);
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
    const prompt = `Inspect ${terminalLink}. Apply [Retry note](t2-context://v1/preview-annotation/preview-annotation_retry-note). Compare ${terminalLink} again.`;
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
      const before = sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      thisTab.useComposerDraftStore.getState().setPrompt(alphaRef, "alpha draft");
      vi.spyOn(sharedStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toBe(before);

      window.dispatchEvent(new Event("beforeunload"));
      const saved = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(saved.state.draftsByThreadKey[scopedThreadKey(betaRef)]?.prompt).toBe("beta draft");
      expect(saved.state.draftsByThreadKey[scopedThreadKey(alphaRef)]?.prompt).toBe("alpha draft");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  describe("a draft open in two tabs", () => {
    type DraftStore = typeof useComposerDraftStore;
    type DraftActions = ReturnType<DraftStore["getState"]>;
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("two-tab-thread"));
    const image = {
      id: "first",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 1,
      dataUrl: "data:image/png;base64,AA==",
    };
    let sharedStorage: ReturnType<typeof createMemoryStorage>;

    beforeEach(() => {
      sharedStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    const openStore = async (): Promise<DraftStore> => {
      vi.resetModules();
      return (await import("./composerDraftStore")).useComposerDraftStore;
    };
    const savedDraft = () =>
      JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string).state
        .draftsByThreadKey[scopedThreadKey(threadRef)];
    const saveFirstImage = async (uploader: DraftActions) => {
      uploader.setPrompt(threadRef, "uploader draft");
      uploader.addImages(threadRef, hydrateImagesFromPersisted([image]));
      await uploader.syncPersistedAttachments(threadRef, [image]);
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    };
    /** Both tabs load what `seed` saved. */
    const openTabs = async (seed: (uploader: DraftActions) => void) => {
      const uploader = (await openStore()).getState();
      seed(uploader);
      await vi.advanceTimersByTimeAsync(300);
      const editorStore = await openStore();
      return { uploader, editor: editorStore.getState(), editorStore };
    };
    const openEditorBeforeUpload = async (seed: (uploader: DraftActions) => void) => {
      const { uploader, editor } = await openTabs(seed);
      await saveFirstImage(uploader);
      return editor;
    };
    const seedText = (uploader: DraftActions) => uploader.setPrompt(threadRef, "draft");
    const seedSettings = (uploader: DraftActions) =>
      uploader.setRuntimeMode(threadRef, "approval-required");

    it("keeps the first image the other tab saved when this tab edits the prompt", async () => {
      const editor = await openEditorBeforeUpload(seedText);
      editor.setPrompt(threadRef, "edited draft");
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "edited draft", attachments: [image] });
    });

    it.each([
      ["a saved draft", seedText, "follow-up"],
      ["no saved draft", () => {}, "follow-up"],
      ["only a runtime mode saved", seedSettings, "follow-up"],
    ])(
      "does not give the other tab's image to a follow-up typed right after a send: %s",
      async (_name, seed, followUp) => {
        const editor = await openEditorBeforeUpload(seed);
        editor.setPrompt(threadRef, "sent message");
        editor.clearComposerContent(threadRef);
        editor.setPrompt(threadRef, followUp);
        await vi.advanceTimersByTimeAsync(300);
        expect(savedDraft()).toMatchObject({ prompt: followUp, attachments: [] });
      },
    );

    it.each([
      ["during", false],
      ["after", true],
    ])(
      "does not give an image saved while a message uploads to a follow-up typed %s the upload",
      async (_name, finishUpload) => {
        const { uploader, editor } = await openTabs(seedText);
        const upload = Promise.withResolvers<void>();
        editor.clearComposerContent(threadRef, { keepSavedUntil: upload.promise });
        await vi.advanceTimersByTimeAsync(300);
        await saveFirstImage(uploader);
        if (finishUpload) {
          upload.resolve();
          await upload.promise;
        }
        editor.setPrompt(threadRef, "follow-up");
        await vi.advanceTimersByTimeAsync(300);
        expect(savedDraft()).toMatchObject({ prompt: "follow-up", attachments: [] });
      },
    );

    it("does not give the other tab's image to a follow-up typed after an upload finishes", async () => {
      const editor = await openEditorBeforeUpload(seedText);
      const upload = Promise.withResolvers<void>();
      editor.clearComposerContent(threadRef, { keepSavedUntil: upload.promise });
      await vi.advanceTimersByTimeAsync(300);
      upload.resolve();
      await upload.promise;
      editor.setPrompt(threadRef, "follow-up");
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "follow-up", attachments: [] });
    });

    it("keeps the other tab's image when a discarded draft is restored before it is saved", async () => {
      const { uploader, editor, editorStore } = await openTabs(seedText);
      await saveFirstImage(uploader);
      const key = scopedThreadKey(threadRef);
      const discarded = editorStore.getState().draftsByThreadKey[key]!;
      editor.clearComposerContent(threadRef);
      editorStore.setState((state) => ({
        draftsByThreadKey: { ...state.draftsByThreadKey, [key]: discarded },
      }));
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    });

    it("leaves the other tab's draft alone after a send with no follow-up", async () => {
      const editor = await openEditorBeforeUpload(seedSettings);
      editor.setPrompt(threadRef, "sent message");
      editor.clearComposerContent(threadRef);
      await vi.advanceTimersByTimeAsync(300);
      expect(savedDraft()).toMatchObject({ prompt: "uploader draft", attachments: [image] });
    });
  });

  it("keeps a new image saved when its verification flush cannot read storage", async () => {
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const tab = await import("./composerDraftStore");
      const store = tab.useComposerDraftStore.getState();
      store.setPrompt(threadRef, "with image");
      await vi.advanceTimersByTimeAsync(300);

      const image = makeImage({ id: "img-retry", previewUrl: "blob:img-retry" });
      store.addImage(threadRef, image);
      const attachment = {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: "data:image/png;base64,AA==",
      };
      vi.spyOn(sharedStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      expect(await store.syncPersistedAttachments(threadRef, [attachment])).toBe(false);

      const draft = () =>
        tab.useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(threadRef)];
      expect(draft()?.persistedAttachments).toEqual([attachment]);
      expect(draft()?.nonPersistedImageIds).toEqual([image.id]);
      window.dispatchEvent(new Event("beforeunload"));
      expect(draft()?.nonPersistedImageIds).toEqual([]);
      const saved = JSON.parse(sharedStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) as string);
      expect(saved.state.draftsByThreadKey[scopedThreadKey(threadRef)]?.attachments).toEqual([
        attachment,
      ]);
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
      `Compare with [${attached.label}](t2-context://v1/thread/${attached.contextId}) `,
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
      `Run it on [${vps.label}](t2-context://v1/environment/${vps.contextId}) `,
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

  it("drops the chip with the record and removes an otherwise empty draft", () => {
    const store = useComposerDraftStore.getState();
    store.addEnvironmentContexts(threadRef, [vps]);
    store.setEnvironmentContexts(threadRef, []);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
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
  const sharedDraftId = DraftId.make("draft-shared");
  const localDraftId = DraftId.make("draft-local");
  const remoteDraftId = DraftId.make("draft-remote");

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("clears composer data for one environment without touching another", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, otherThreadId);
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
      useComposerDraftStore.setState({
        rewindingThreadKeys: new Set([
          threadKeyFor(threadId, TEST_ENVIRONMENT_ID),
          threadKeyFor(otherThreadId, OTHER_TEST_ENVIRONMENT_ID),
        ]),
      });

      onTestFinished(clearAllComposerDraftHistory);
      const cachedChips = (draftKey: string) =>
        getOrCreateComposerDraftPayloads(
          draftKey,
          () => new Set(["deleted chip"]),
          (chips) => chips.clear(),
        );
      // An emptied draft keeps its undo history without a store row.
      const emptiedLocalChips = cachedChips(
        composerTargetKey(scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-emptied"))),
      );
      const localDraftChips = cachedChips(localDraftId);
      const remoteThreadChips = cachedChips(composerTargetKey(remoteThreadRef));

      clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

      expect(emptiedLocalChips.size).toBe(0);
      expect(localDraftChips.size).toBe(0);
      expect(remoteThreadChips.size).toBe(1);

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
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-draft");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("clears an environment's question attachment drafts", () => {
    const store = useComposerDraftStore.getState();
    const localQuestionDraftId = questionAttachmentDraftId(
      TEST_ENVIRONMENT_ID,
      threadId,
      "request-1",
      "question-1",
    );
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setPrompt(localQuestionDraftId, "question answer");
      store.addImages(localQuestionDraftId, [
        makeImage({ id: "img-question", previewUrl: "blob:local-question" }),
      ]);

      clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

      const next = useComposerDraftStore.getState();
      expect(next.getComposerDraft(localQuestionDraftId)).toBeNull();
      expect(partializeComposerDraftStoreState(next).draftsByThreadKey).not.toHaveProperty(
        localQuestionDraftId,
      );
      expect(revokeSpy).toHaveBeenCalledWith("blob:local-question");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("does not save an environment's message that is still uploading after it is removed", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const localThreadKey = threadKeyFor(threadId, TEST_ENVIRONMENT_ID);
    const upload = Promise.withResolvers<void>();
    store.setPrompt(localThreadRef, "message being sent");
    store.clearComposerContent(localThreadRef, { keepSavedUntil: upload.promise });
    expect(useComposerDraftStore.getState().sendingDraftsByThreadKey).toHaveProperty(
      localThreadKey,
    );

    clearComposerDraftsEnvironment(TEST_ENVIRONMENT_ID);

    const next = useComposerDraftStore.getState();
    expect(next.sendingDraftsByThreadKey).not.toHaveProperty(localThreadKey);
    expect(partializeComposerDraftStoreState(next).draftsByThreadKey).not.toHaveProperty(
      localThreadKey,
    );
    upload.resolve();
  });

  it("keeps a group draft apart from the project's ordinary draft, through a reload", () => {
    const store = useComposerDraftStore.getState();
    const group = { id: "group-1", name: "Launch" };
    const logicalKey = scopedProjectKey(projectRef);
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "ordinary draft");
    store.setLogicalProjectDraftThreadId(logicalKey, projectRef, otherDraftId, {
      threadId: otherThreadId,
      group,
    });

    // An ordinary New thread still opens its own draft, and never the group's.
    const next = useComposerDraftStore.getState();
    expect(next.getDraftSessionByLogicalProjectKey(logicalKey)?.draftId).toBe(draftId);
    expect(next.getComposerDraft(draftId)?.prompt).toBe("ordinary draft");
    expect(next.getDraftSessionByLogicalProjectKey(logicalKey, group.id)?.draftId).toBe(
      otherDraftId,
    );

    // The empty group draft keeps its group when it moves machine and when the app reloads.
    next.setDraftThreadContext(otherDraftId, { projectRef: remoteProjectRef });
    const state = useComposerDraftStore.getState();
    const hydrated = useComposerDraftStore.persist.getOptions().merge!(
      JSON.parse(JSON.stringify(partializeComposerDraftStoreState(state))),
      useComposerDraftStore.getInitialState(),
    );
    expect(hydrated.draftThreadsByThreadKey[otherDraftId]).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      logicalProjectKey: logicalKey,
      group,
    });
    expect(hydrated.draftThreadsByThreadKey[draftId]?.group).toBeUndefined();
    expect(hydrated.logicalProjectDraftThreadKeyByLogicalProjectKey[logicalKey]).toBe(draftId);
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

  it("clears only matching project draft mapping entries", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "hello");

    store.clearProjectDraftThreadById(projectRef, otherDraftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      threadId,
    );

    store.clearProjectDraftThreadById(projectRef, draftId);
    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  // regression: #1264 deleting a project must release its draft thread's image blob URLs
  it("revokes draft image blob URLs when clearing a project's draft thread", () => {
    const store = useComposerDraftStore.getState();
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn<(url: string) => void>();
    URL.revokeObjectURL = revokeSpy;

    try {
      store.setProjectDraftThreadId(projectRef, draftId, { threadId });
      store.addImage(draftId, makeImage({ id: "img-project-clear", previewUrl: "blob:clear" }));

      store.clearProjectDraftThreadId(projectRef);

      expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
      expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
      expect(revokeSpy).toHaveBeenCalledWith("blob:clear");
    } finally {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    }
  });

  it("clears empty composer drafts when remapping a project to a new draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });

    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)?.threadId).toBe(
      otherThreadId,
    );
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("keeps a draft with an open page when remapping a project to a new draft thread", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    applyPreviewServerSnapshot(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId), {
      threadId,
      tabId: "tab-link",
      navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
      canGoBack: false,
      canGoForward: false,
      updatedAt: "2026-10-09T00:00:00.000Z",
    });
    try {
      store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

      expect(useComposerDraftStore.getState().getDraftThread(draftId)?.threadId).toBe(threadId);
      const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
      expect(persisted.draftThreadsByThreadKey[draftId]?.threadId).toBe(threadId);
    } finally {
      resetPreviewStateForTests();
    }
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

  it("clears every session for a project, including unmapped invested drafts", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "invested");
    store.setProjectDraftThreadId(projectRef, otherDraftId, { threadId: otherThreadId });

    store.clearProjectDraftThreadId(projectRef);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toBeNull();
    expect(useComposerDraftStore.getState().getDraftThread(otherDraftId)).toBeNull();
    expect(draftByKey(draftId)).toBeUndefined();
  });

  it("keeps composer drafts when the thread is still mapped by another project", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setProjectDraftThreadId(otherProjectRef, sharedDraftId, { threadId });
    store.setPrompt(sharedDraftId, "keep me");

    store.clearProjectDraftThreadId(projectRef);

    expect(useComposerDraftStore.getState().getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(
      useComposerDraftStore.getState().getDraftThreadByProjectRef(otherProjectRef)?.threadId,
    ).toBe(threadId);
    expect(draftByKey(sharedDraftId)?.prompt).toBe("keep me");
  });

  it("does not clear composer drafts for existing server threads during promotion cleanup", () => {
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    store.setPrompt(threadRef, "keep me");

    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));

    expect(useComposerDraftStore.getState().getDraftThread(threadRef)).toBeNull();
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("keep me");
  });

  it("promotes matching thread ids separately for each environment", () => {
    const store = useComposerDraftStore.getState();
    const localThreadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const remoteThreadRef = scopeThreadRef(OTHER_TEST_ENVIRONMENT_ID, threadId);

    store.setProjectDraftThreadId(projectRef, localDraftId, { threadId });
    store.setPrompt(localDraftId, "local draft");
    store.setProjectDraftThreadId(remoteProjectRef, remoteDraftId, { threadId });
    store.setPrompt(remoteDraftId, "remote draft");

    markPromotedDraftThreadByRef(localThreadRef);

    expect(store.getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(store.getDraftThreadByProjectRef(remoteProjectRef)?.threadId).toBe(threadId);
    expect(store.getDraftThreadByRef(localThreadRef)?.promotedTo).toEqual(localThreadRef);
    expect(store.getDraftThreadByRef(remoteThreadRef)?.promotedTo).toBeNull();
    expect(draftByKey(localDraftId)?.prompt).toBe("local draft");
    expect(draftByKey(remoteDraftId)?.prompt).toBe("remote draft");

    markPromotedDraftThreadByRef(remoteThreadRef);

    expect(store.getDraftThreadByProjectRef(projectRef)).toBeNull();
    expect(store.getDraftThreadByProjectRef(remoteProjectRef)).toBeNull();
    expect(store.getDraftThreadByRef(localThreadRef)?.promotedTo).toEqual(localThreadRef);
    expect(store.getDraftThreadByRef(remoteThreadRef)?.promotedTo).toEqual(remoteThreadRef);
    expect(draftByKey(localDraftId)?.prompt).toBe("local draft");
    expect(draftByKey(remoteDraftId)?.prompt).toBe("remote draft");
  });

  it("keeps background submission pending until navigation or failure releases it", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    const ref = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
    const key = scopedThreadKey(ref);
    beginBackgroundDraftSubmissionByRef(ref);
    expect(useComposerDraftStore.getState().backgroundSubmissionThreadKeys[key]).toBe(true);
    clearBackgroundDraftSubmissionByRef(ref);
    expect(useComposerDraftStore.getState().backgroundSubmissionThreadKeys[key]).toBeUndefined();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).not.toBeNull();
    beginBackgroundDraftSubmissionByRef(ref);
    finalizePromotedDraftThreadByRef(ref);
    expect(useComposerDraftStore.getState().backgroundSubmissionThreadKeys[key]).toBeUndefined();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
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

  it("restores a sent draft unpromoted when reloaded before its uploads finish", async () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "unsent message");
    markPromotedDraftThreadByRef(scopeThreadRef(TEST_ENVIRONMENT_ID, threadId));
    const upload = Promise.withResolvers<void>();
    store.clearComposerContent(draftId, { keepSavedUntil: upload.promise });
    const reload = () =>
      useComposerDraftStore.persist.getOptions().merge!(
        JSON.parse(
          JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
        ),
        useComposerDraftStore.getInitialState(),
      );

    const duringUpload = reload();
    expect(duringUpload.draftThreadsByThreadKey[draftId]?.promotedTo).toBeNull();
    expect(duringUpload.draftsByThreadKey[draftId]?.prompt).toBe("unsent message");

    upload.resolve();
    await upload.promise;
    expect(reload().draftThreadsByThreadKey[draftId]?.promotedTo).toEqual(
      scopeThreadRef(TEST_ENVIRONMENT_ID, threadId),
    );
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


  it("keeps a picked workspace marked as picked when a draft moves environment", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId, envMode: "local" });
    store.setDraftThreadContext(draftId, { envMode: "local", workspaceExplicit: true });

    store.setDraftThreadContext(draftId, { projectRef: remoteProjectRef });

    expect(useComposerDraftStore.getState().getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      envMode: "local",
      workspaceExplicit: true,
    });
  });

  it("clears stale upload metadata when retargeting a draft to another environment", () => {
    const store = useComposerDraftStore.getState();
    const hydratedFile: ComposerFileAttachment = {
      ...makeFile("file-cross-environment"),
      file: null,
      uploadedAttachmentId: "local-environment-upload",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };

    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.addFiles(draftId, [hydratedFile]);

    store.setProjectDraftThreadId(remoteProjectRef, draftId, { threadId });

    const file = store.getComposerDraft(draftId)?.files[0];
    expect(file).toMatchObject({
      id: hydratedFile.id,
      file: null,
    });
    expect(file?.uploadedAttachmentId).toBeUndefined();
    expect(file?.uploadEnvironmentId).toBeUndefined();
    expect(file && composerFileNeedsReattach(file)).toBe(true);
  });

  it("rechecks balancing when an empty draft is remapped to another project member", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: TEST_ENVIRONMENT_ID,
    });
    store.setProjectDraftThreadId(remoteProjectRef, draftId, { threadId });
    expect(store.getDraftThread(draftId)).toMatchObject({
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    });
    store.setDraftThreadContext(draftId, { loadBalancedEnvironmentId: OTHER_TEST_ENVIRONMENT_ID });
    store.setDraftThreadContext(draftId, { projectRef });
    expect(store.getDraftThread(draftId)).toMatchObject({
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    });
  });

  it("pins manual workspace choices and can return to automatic routing without losing the prompt", () => {
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId, { threadId });
    store.setPrompt(draftId, "keep this prompt");
    store.setDraftThreadContext(draftId, {
      projectRef: remoteProjectRef,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: OTHER_TEST_ENVIRONMENT_ID,
    });
    expect(store.getDraftThread(draftId)).toMatchObject({
      environmentId: OTHER_TEST_ENVIRONMENT_ID,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: OTHER_TEST_ENVIRONMENT_ID,
    });
    store.setDraftThreadContext(draftId, { branch: "feature/pinned" });
    expect(store.getDraftThread(draftId)?.environmentSelection).toBe("manual");
    store.setDraftThreadContext(draftId, {
      branch: null,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    });
    expect(store.getDraftThread(draftId)).toMatchObject({
      branch: null,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    });
    expect(store.getComposerDraft(draftId)?.prompt).toBe("keep this prompt");
  });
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
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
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

it("takes an unsent draft along when its thread moves to another machine", () => {
  resetComposerDraftStore();
  const here = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("thread-moving"));
  const there = scopeThreadRef(EnvironmentId.make("environment-there"), ThreadId.make("moved"));
  type Shell = Pick<EnvironmentThreadShell, "handoff">;
  const move = { handoffId: "handoff", environmentId: there.environmentId, label: "There" };
  const shellAtom = Atom.make<Shell | null>({ handoff: { ...move, state: "departing" } });
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  onTestFinished(
    subscribeMovedComposerDrafts({
      registry,
      threadRefsAtom: Atom.make<ReadonlyArray<ScopedThreadRef>>([here]),
      threadShellAtom: () => shellAtom,
      catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }),
    }),
  );
  const store = useComposerDraftStore.getState();
  store.setPrompt(here, "Half-written message");
  expect(store.getComposerDraft(here)?.prompt).toBe("Half-written message");

  registry.set(shellAtom, {
    handoff: { ...move, state: "departed", threadId: there.threadId },
  });

  expect(store.getComposerDraft(there)?.prompt).toBe("Half-written message");
  expect(store.getComposerDraft(here)).toBeNull();
});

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

  it("keeps a pick matching the old model while an earlier pick is still in flight", () => {
    const h = modelReconciliationHarness(TEST_ENVIRONMENT_ID, threadId);
    const store = useComposerDraftStore.getState();
    const original = h.model();
    const other = { ...original, model: "remote-model" };
    store.setModelSelection(threadRef, other, { explicit: true });
    h.showInFlightPick(other);
    store.setModelSelection(threadRef, original, { explicit: true });
    h.showInFlightPick(original);
    const latest = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(latest?.modelSelectionByProvider[original.instanceId]).toEqual(original);

    // The earlier pick lands, then the latest one is rejected.
    h.update({ modelSelection: other });
    h.showInFlightPick(null);
    expect(h.model()).toEqual(other);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBe(latest);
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

  it("retains an unavailable provider pick through differing durable model updates", () => {
    const store = useComposerDraftStore.getState();
    const pick = createModelSelection(CODEX_SECONDARY_INSTANCE, "gpt-5.5", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    // A remembered primary pick is the visible fallback while the secondary is unavailable.
    const primary = modelSelection(CODEX_DRIVER, DEFAULT_MODEL);
    store.setModelSelection(threadRef, primary);
    store.setModelSelection(threadRef, pick, { explicit: true });
    const before = draftFor(threadId, TEST_ENVIRONMENT_ID);
    const h = modelReconciliationHarness(TEST_ENVIRONMENT_ID, threadId);
    h.update({ modelSelection: primary });
    const fallback = deriveEffectiveComposerModelState({
      threadStarted: false,
      draft: before,
      providers: [],
      selectedProvider: CODEX_DRIVER,
      selectedInstanceId: CODEX_INSTANCE,
      threadModelSelection: h.model(),
      projectModelSelection: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    });
    expect(fallback.selectedModel).toBe(h.model().model);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);

    for (const modelSelection of [
      { ...pick, instanceId: CODEX_INSTANCE },
      { ...pick, model: "gpt-5.4" },
      { ...pick, options: [{ id: "reasoningEffort", value: "high" }] },
      {
        ...pick,
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "fastMode", value: true },
        ],
      },
    ]) {
      h.update({ modelSelection });
      expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, options: pick.options!.toReversed() } });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)).toBeUndefined();
  });

  it("marks picker writes explicit and seeding writes non-explicit", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBeUndefined();

    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"), {
      explicit: true,
    });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBe(true);

    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"), {
      replaceOptions: true,
    });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBeUndefined();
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

  // regression: #6011 new threads ignored project default models unless edits are marked explicit
  it("marks trait edits as explicit model intent", () => {
    const store = useComposerDraftStore.getState();
    store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"));
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBeUndefined();

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "xhigh" }),
    );

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionExplicit).toBe(true);
    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_INSTANCE],
    ).toEqual(modelSelection(CODEX_DRIVER, "gpt-5.4", { reasoningEffort: "xhigh" }));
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

    it.each([false, true])(
      "an explicit optionless pick overrides base traits when threadStarted=%s",
      (threadStarted) => {
        const store = useComposerDraftStore.getState();
        store.setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"), {
          explicit: true,
          replaceOptions: true,
        });
        expect(effective(threadStarted)).toEqual({ model: "gpt-5.4", options: [] });
      },
    );

    it("restores saved traits when the base model uses an alias", () => {
      useComposerDraftStore
        .getState()
        .setModelSelection(threadRef, modelSelection(CODEX_DRIVER, "gpt-5.4"), {
          explicit: true,
          replaceOptions: true,
        });
      expect(
        effective(true, modelSelection(CODEX_DRIVER, "5.4", { reasoningEffort: "low" })),
      ).toEqual({ model: "gpt-5.4", options: toSelections({ reasoningEffort: "low" }) });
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

  it("stores provider option changes on a selected custom instance", () => {
    const store = useComposerDraftStore.getState();

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "low" }),
      {
        instanceId: CODEX_SECONDARY_INSTANCE,
        model: "gpt-5-codex",
        persistSticky: true,
      },
    );

    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_SECONDARY_INSTANCE],
    ).toEqual(
      expect.objectContaining({
        instanceId: CODEX_SECONDARY_INSTANCE,
        model: "gpt-5-codex",
        options: [{ id: "reasoningEffort", value: "low" }],
      }),
    );
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.activeProvider).toBe(CODEX_SECONDARY_INSTANCE);
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBe(CODEX_SECONDARY_INSTANCE);
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toBe(
      undefined,
    );
    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_SECONDARY_INSTANCE],
    ).toEqual(
      expect.objectContaining({
        instanceId: CODEX_SECONDARY_INSTANCE,
        options: [{ id: "reasoningEffort", value: "low" }],
      }),
    );
    expect(
      useComposerDraftStore.getState().stickyOptionsByModelByProvider[CODEX_SECONDARY_INSTANCE],
    ).toEqual({ "gpt-5-codex": [{ id: "reasoningEffort", value: "low" }] });

    // A custom slug that matches a Codex alias stays exact; the picker already resolved it.
    store.setModelSelection(threadRef, createModelSelection(CODEX_SECONDARY_INSTANCE, "gpt-5.3"), {
      explicit: true,
      replaceOptions: true,
    });
    expect(
      draftFor(threadId, TEST_ENVIRONMENT_ID)?.modelSelectionByProvider[CODEX_SECONDARY_INSTANCE]
        ?.model,
    ).toBe("gpt-5.3");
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

  it("keeps the sticky model's own traits when traits change on another shown model", () => {
    const store = useComposerDraftStore.getState();
    store.setStickyModelSelection(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", { reasoningEffort: "xhigh" }),
    );

    store.setProviderModelOptions(
      threadRef,
      CODEX_DRIVER,
      toSelections({ reasoningEffort: "low" }),
      { instanceId: CODEX_INSTANCE, model: "gpt-5.4", persistSticky: true },
    );
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", { reasoningEffort: "xhigh" }),
    );
    expect(
      useComposerDraftStore.getState().stickyOptionsByModelByProvider[CODEX_INSTANCE]?.["gpt-5.4"],
    ).toEqual(toSelections({ reasoningEffort: "low" }));

    store.setProviderModelOptions(threadRef, CODEX_DRIVER, null, {
      instanceId: CODEX_INSTANCE,
      model: "gpt-5.4",
      persistSticky: true,
    });

    const state = useComposerDraftStore.getState();
    expect(state.stickyModelSelectionByProvider[CODEX_INSTANCE]).toEqual(
      modelSelection(CODEX_DRIVER, "gpt-5.3-codex", { reasoningEffort: "xhigh" }),
    );
    expect(state.stickyOptionsByModelByProvider[CODEX_INSTANCE]?.["gpt-5.4"]).toBeUndefined();
  });

  it("seeds per-model memory from a persisted sticky selection on upgrade", () => {
    const persistApi = useComposerDraftStore.persist as unknown as {
      getOptions: () => {
        merge: (
          persistedState: unknown,
          currentState: ReturnType<typeof useComposerDraftStore.getState>,
        ) => Pick<
          ReturnType<typeof useComposerDraftStore.getState>,
          "stickyModelSelectionByProvider" | "stickyOptionsByModelByProvider"
        >;
      };
    };
    const mergedState = persistApi.getOptions().merge(
      {
        stickyModelSelectionByProvider: {
          [CODEX_INSTANCE]: {
            instanceId: CODEX_INSTANCE,
            model: "gpt-5.3-codex",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        },
      },
      useComposerDraftStore.getInitialState(),
    );

    expect(mergedState.stickyOptionsByModelByProvider).toEqual({
      [CODEX_INSTANCE]: { "gpt-5.3-codex": [{ id: "reasoningEffort", value: "low" }] },
    });
  });
});

describe("composerDraftStore sticky composer settings", () => {
  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("preserves sticky provider options when model selection omits options", () => {
    const store = useComposerDraftStore.getState();

    store.setStickyModelSelection(
      modelSelection(CURSOR_DRIVER, "composer-2", {
        fastMode: false,
      }),
    );
    store.setStickyModelSelection(modelSelection(CURSOR_DRIVER, "composer-2.5"));

    expect(
      useComposerDraftStore.getState().stickyModelSelectionByProvider[CURSOR_INSTANCE],
    ).toEqual(
      modelSelection(CURSOR_DRIVER, "composer-2.5", {
        fastMode: false,
      }),
    );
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

  it("replaces a non-explicit stale model and its options with sticky state", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-stale-sticky-seed");

    store.setModelSelection(
      draftId,
      modelSelection(CODEX_DRIVER, "stale-model", { reasoningEffort: "low" }),
    );
    store.setStickyModelSelection(
      modelSelection(CODEX_DRIVER, "sticky-model", { reasoningEffort: "xhigh" }),
    );
    store.applyStickyState(draftId);

    expect(draftByKey(draftId)).toMatchObject({
      activeProvider: CODEX_INSTANCE,
      modelSelectionByProvider: {
        [CODEX_INSTANCE]: modelSelection(CODEX_DRIVER, "sticky-model", {
          reasoningEffort: "xhigh",
        }),
      },
    });
  });

  // regression: #6011 a stale seeded model overrode the project default
  it("clears a non-explicit stale model when there is no sticky state", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-stale-without-sticky");

    store.setModelSelection(draftId, modelSelection(CODEX_DRIVER, "stale-model"));
    store.applyStickyState(draftId);

    expect(draftByKey(draftId)).toBeUndefined();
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

  it.each([1, 2])(
    "keeps the legacy sticky Codex selection when v%s storage omitted the provider",
    async (version) => {
      vi.useFakeTimers();
      try {
        const stickySelection = modelSelection(CODEX_DRIVER, "gpt-5.6-terra", {
          reasoningEffort: "xhigh",
        });
        const storage = useComposerDraftStore.persist.getOptions().storage;
        expect(storage).toBeDefined();
        storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
          version,
          state: {
            draftsByThreadId: {},
            draftThreadsByThreadId: {},
            projectDraftThreadIdByProjectId: {},
            stickyModel: stickySelection.model,
            stickyModelOptions: providerModelOptions({
              [CODEX_DRIVER]: { reasoningEffort: "xhigh" },
            }),
          },
        } as never);
        await vi.advanceTimersByTimeAsync(300);

        await useComposerDraftStore.persist.rehydrate();

        expect(useComposerDraftStore.getState()).toMatchObject({
          stickyModelSelectionByProvider: { [CODEX_INSTANCE]: stickySelection },
          stickyActiveProvider: null,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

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

  it("keeps v8 file-only draft sessions and their seeded models", async () => {
    vi.useFakeTimers();
    try {
      const uploadedDraftId = DraftId.make("draft-legacy-uploaded-file");
      const markerDraftId = DraftId.make("draft-legacy-file-marker");
      const uploadedThreadId = ThreadId.make("thread-legacy-uploaded-file");
      const markerThreadId = ThreadId.make("thread-legacy-file-marker");
      const staleSelection = modelSelection(CODEX_DRIVER, "gpt-5.4");
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 8,
        state: {
          draftsByThreadKey: {
            [uploadedDraftId]: {
              prompt: "",
              attachments: [],
              files: [
                {
                  id: "file-uploaded",
                  name: "uploaded-report.pdf",
                  mimeType: "application/pdf",
                  sizeBytes: 128,
                  attachmentId: "attachment-uploaded",
                  environmentId: TEST_ENVIRONMENT_ID,
                },
              ],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
            },
            [markerDraftId]: {
              prompt: "",
              attachments: [],
              files: [
                {
                  id: "file-needs-reattach",
                  name: "local-notes.txt",
                  mimeType: "text/plain",
                  sizeBytes: 64,
                },
              ],
              modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
              activeProvider: CODEX_INSTANCE,
              runtimeMode: "approval-required",
            },
          },
          draftThreadsByThreadKey: {
            [uploadedDraftId]: draftThread(uploadedThreadId),
            [markerDraftId]: draftThread(markerThreadId),
          },
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
          stickyModelSelectionByProvider: {},
          stickyActiveProvider: null,
        },
      } as never);
      await vi.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      expect(draftByKey(uploadedDraftId)).toMatchObject({
        files: [
          {
            id: "file-uploaded",
            name: "uploaded-report.pdf",
            uploadedAttachmentId: "attachment-uploaded",
            uploadEnvironmentId: TEST_ENVIRONMENT_ID,
          },
        ],
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
      });
      expect(draftByKey(markerDraftId)).toMatchObject({
        files: [
          {
            id: "file-needs-reattach",
            name: "local-notes.txt",
            file: null,
          },
        ],
        modelSelectionByProvider: { [CODEX_INSTANCE]: staleSelection },
        activeProvider: CODEX_INSTANCE,
        runtimeMode: "approval-required",
      });
      expect(draftByKey(markerDraftId)?.files.every(composerFileNeedsReattach)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("upgrades v5 selections that name a provider and keep options in an object", async () => {
    vi.useFakeTimers();
    try {
      const legacySelection = {
        provider: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "high", fastMode: true },
      };
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 5,
        state: {
          draftsByThreadKey: {
            [serverThreadKey]: {
              prompt: "keep this draft",
              attachments: [],
              modelSelectionByProvider: { codex: legacySelection },
              activeProvider: "codex",
            },
          },
          draftThreadsByThreadKey: {},
          stickyModelSelectionByProvider: { codex: legacySelection },
          stickyActiveProvider: "codex",
        },
      } as never);
      await vi.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      const upgraded = modelSelection(CODEX_DRIVER, "gpt-5.4", {
        reasoningEffort: "high",
        fastMode: true,
      });
      expect(draftByKey(serverThreadKey)).toMatchObject({
        prompt: "keep this draft",
        modelSelectionByProvider: { [CODEX_INSTANCE]: upgraded },
      });
      expect(useComposerDraftStore.getState().stickyModelSelectionByProvider).toEqual({
        [CODEX_INSTANCE]: upgraded,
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

  it("removeItem cancels a pending setItem write", () => {
    const base = createMockStorage();
    const storage = createDeferredStorage(base, serialize);

    storage.setItem("key", "v1");
    storage.removeItem("key");

    vi.advanceTimersByTime(300);
    expect(serialize).not.toHaveBeenCalled();
    expect(base.setItem).not.toHaveBeenCalled();
    expect(base.removeItem).toHaveBeenCalledWith("key");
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
  const reviewLink = "[b.ts L4](t2-context://v1/review-comment/review-comment_rc-1)";
  const annotation = {
    id: "ann-1",
    pageUrl: "http://localhost:3000/",
    pageTitle: "Home",
    comment: "Bigger",
    elements: [],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const annotationLink = "[Bigger](t2-context://v1/preview-annotation/preview-annotation_ann-1)";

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

    store.setPrompt(threadRef, "```ts\nconst x = 1;\n```");
    store.addReviewComment(threadRef, reviewComment);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(
      `\`\`\`ts\nconst x = 1;\n\`\`\`\n${reviewLink} `,
    );
    store.removeReviewComment(threadRef, "rc-1");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("```ts\nconst x = 1;\n```");
  });

  it("keeps bulk-set review records and their inline references in sync", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "Explain this pull request.");
    store.setReviewComments(threadRef, [reviewComment]);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(
      `Explain this pull request. ${reviewLink} `,
    );
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.reviewComments).toEqual([reviewComment]);

    store.setReviewComments(threadRef, []);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("Explain this pull request.");
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.reviewComments).toEqual([]);
  });

  it("hands new review comments to a registered caret handler instead of appending", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "look");
    const seen: string[] = [];
    store.setContextInsertionHandler(threadRef, (references) => {
      seen.push(...references.map((reference) => reference.contextId));
      return true;
    });
    store.addReviewComment(threadRef, reviewComment);
    expect(seen).toEqual(["review-comment_rc-1"]);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe("look");
    store.setContextInsertionHandler(threadRef, null);
    store.addReviewComment(threadRef, { ...reviewComment, id: "rc-2" });
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(
      "look [b.ts L4](t2-context://v1/review-comment/review-comment_rc-2) ",
    );
  });

  it("does not overwrite a prompt update made by the caret handler", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "before after");
    store.setContextInsertionHandler(threadRef, (references) => {
      const reference = references[0];
      if (!reference) return false;
      useComposerDraftStore
        .getState()
        .setPrompt(
          threadRef,
          `before [${reference.label}](t2-context://v1/${reference.kind}/${reference.contextId}) after`,
        );
      return true;
    });

    store.addReviewComment(threadRef, reviewComment);

    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.prompt).toBe(`before ${reviewLink} after`);
    expect(draftFor(threadId, TEST_ENVIRONMENT_ID)?.reviewComments).toEqual([reviewComment]);
    store.setContextInsertionHandler(threadRef, null);
  });

  it("keeps links for retained context when clearing text and attachments", () => {
    const store = useComposerDraftStore.getState();
    store.addReviewComment(threadRef, reviewComment);
    store.addPreviewAnnotation(threadRef, annotation);
    store.clearComposerPromptAndImages(threadRef);
    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(draft?.prompt).toContain(reviewLink);
    expect(draft?.prompt).toContain(annotationLink);
    expect(draft?.reviewComments).toEqual([reviewComment]);
    expect(draft?.previewAnnotations).toEqual([annotation]);
  });
});

describe("composerDraftStore attachment references", () => {
  const threadId = ThreadId.make("thread-attachment-refs");
  const threadRef = scopeThreadRef(TEST_ENVIRONMENT_ID, threadId);
  const fileLink = "[notes.txt](t2-context://v1/file/file_file-1)";
  const imageLink = "[shot.png](t2-context://v1/image/image_img-1)";

  beforeEach(() => {
    resetComposerDraftStore();
  });

  it("reports which attachments it accepted so only those get chips", () => {
    const store = useComposerDraftStore.getState();
    const file = {
      type: "file" as const,
      id: "file-1",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
      file: null,
      uploadedAttachmentId: "p",
      uploadEnvironmentId: TEST_ENVIRONMENT_ID,
    };
    expect(store.addFiles(threadRef, [file])).toEqual({
      addedIds: ["file-1"],
      committedIds: ["file-1"],
    });
    expect(store.addFiles(threadRef, [{ ...file, id: "file-2" }])).toEqual({
      addedIds: [],
      committedIds: [],
    });
    const image = makeImage({ id: "img-1", previewUrl: "blob:img-1", name: "shot.png" });
    expect(store.addImages(threadRef, [image])).toEqual(["img-1"]);
    expect(
      store.addImages(threadRef, [{ ...image, id: "img-2", previewUrl: "blob:img-2" }]),
    ).toEqual([]);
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

  it("moves a needs-reattach marker's chip to the re-picked file", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadRef, "see [notes.txt](t2-context://v1/file/file_marker-1) ok");
    store.addFiles(threadRef, [
      {
        type: "file",
        id: "marker-1",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
        file: null,
      },
    ]);
    const added = store.addFiles(threadRef, [
      {
        type: "file",
        id: "fresh-1",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
        file: new File(["abc"], "notes.txt", { type: "text/plain" }),
      },
    ]);
    const draft = draftFor(threadId, TEST_ENVIRONMENT_ID);
    expect(added).toEqual({ addedIds: [], committedIds: ["fresh-1"] });
    expect(draft?.files.map((file) => file.id)).toEqual(["fresh-1"]);
    expect(draft?.prompt).toBe("see [notes.txt](t2-context://v1/file/file_fresh-1) ok");
  });

  it("appends chips for persisted files that predate references", () => {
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
            prompt: "old",
            attachments: [],
            files: [{ id: "file-1", name: "notes.txt", mimeType: "text/plain", sizeBytes: 3 }],
          },
        },
        draftThreadsByThreadId: {},
        projectDraftThreadIdByProjectKey: {},
      },
      useComposerDraftStore.getInitialState(),
    );
    expect(mergedState.draftsByThreadKey[threadKeyFor(threadId)]?.prompt).toBe(`old ${fileLink} `);
  });

  it("preserves canonical references when another producer ID matches their namespace", () => {
    const prompt =
      "![x.png](t2-context://v1/image/image_x) ![image_x.png](t2-context://v1/image/image_image_x)";
    const merged = useComposerDraftStore.persist.getOptions().merge!(
      {
        draftsByThreadKey: {
          [threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]: {
            prompt,
            attachments: ["x", "image_x"].map((id) => ({
              id,
              name: `${id}.png`,
              mimeType: "image/png",
              sizeBytes: 1,
              dataUrl: "data:image/png;base64,YQ==",
            })),
          },
        },
      },
      useComposerDraftStore.getInitialState(),
    );
    expect(merged.draftsByThreadKey[threadKeyFor(threadId, TEST_ENVIRONMENT_ID)]?.prompt).toBe(
      prompt,
    );
  });
});

describe("Spaces composer draft", () => {
it("persists child-page selector edits without changing completed snapshots or newer selectors", async () => {
  const selector = {
    version: 1,
    selection: "current",
    kind: "page",
    contextId: "p",
    label: "Page",
    environmentId: TEST_ENVIRONMENT_ID,
    pageId: "page",
    includeChildPages: false,
  };
  const copied = {
    version: 1,
    kind: "page",
    contextId: "copied",
    label: "Copied",
    environmentId: TEST_ENVIRONMENT_ID,
    spaceId: "s",
    pageId: "page",
    title: "Old title",
    snapshot: {
      version: 1,
      includeChildPages: false,
      truncated: false,
      text: "Old snapshot",
      contentHash: `sha256:${"a".repeat(64)}`,
      sources: [
        {
          environmentId: TEST_ENVIRONMENT_ID,
          spaceId: "s",
          pageId: "page",
          revision: 1,
          blockIds: [],
        },
      ],
    },
  };
  const contextDraft = {
    selectors: [selector],
    records: [
      copied,
      { version: 1, kind: "future", contextId: "future", label: "Future", payload: { keep: true } },
    ],
  };
  const key = threadKeyFor(ThreadId.make("spaces-recovery"), TEST_ENVIRONMENT_ID);
  const merged = useComposerDraftStore.persist.getOptions().merge!(
    {
      draftsByThreadKey: {
        [key]: {
          prompt: "[Page](t2-context://v1/page/p) [Copied](t2-context://v1/page/copied)",
          attachments: [],
          contextDraft,
        },
      },
    },
    useComposerDraftStore.getInitialState(),
  );
  expect(merged.draftsByThreadKey[key]?.contextDraft).toEqual(contextDraft);
  vi.useFakeTimers();
  try {
    useComposerDraftStore.setState(merged);
    const store = useComposerDraftStore.getState();
    const target = scopeThreadRef(TEST_ENVIRONMENT_ID, ThreadId.make("spaces-recovery"));
    const original = store.getComposerDraft(target)!.contextDraft!.selectors[0]!;
    store.setSpaceContextIncludeChildPages(target, original, true);
    const changed = store.getComposerDraft(target)!.contextDraft!;
    expect(changed.selectors[0]?.includeChildPages).toBe(true);
    expect(changed.records).toEqual(contextDraft.records);
    expect(store.getComposerDraft(target)?.prompt).toBe(merged.draftsByThreadKey[key]?.prompt);
    store.setSpaceContextIncludeChildPages(target, original, false);
    expect(store.getComposerDraft(target)?.contextDraft).toEqual(changed);
    await vi.advanceTimersByTimeAsync(300);
    const saved = await useComposerDraftStore.persist
      .getOptions()
      .storage?.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    expect(saved).not.toBeNull();
    resetComposerDraftStore();
    await useComposerDraftStore.persist.rehydrate();
    expect(store.getComposerDraft(target)?.contextDraft).toEqual(changed);
    const current = store.getComposerDraft(target)!.contextDraft!.selectors[0]!;
    store.setSpaceContextIncludeChildPages(target, current, false);
    expect(store.getComposerDraft(target)?.contextDraft?.selectors[0]?.includeChildPages).toBe(
      false,
    );
    expect(store.getComposerDraft(target)?.contextDraft?.records).toEqual(contextDraft.records);
  } finally {
    await useComposerDraftStore.persist.clearStorage();
    resetComposerDraftStore();
    vi.useRealTimers();
  }
  });
});

describe("composerDraftStore checkout pull request", () => {
  const projectId = ProjectId.make("project-checkout");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-other"));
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

  it("is dropped when cleared or when the draft moves to another project", () => {
    store().setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: checkout.branch,
      checkoutPullRequest: checkout,
    });
    store().setDraftThreadContext(draftId, { checkoutPullRequest: null });
    expect(store().getDraftSession(draftId)?.checkoutPullRequest).toBeUndefined();

    store().setDraftThreadContext(draftId, {
      checkoutPullRequest: checkout,
      worktreeRepositories: ["/work/api"],
    });
    // An unrelated change keeps the repository choice; an empty choice is still a choice.
    store().setDraftThreadContext(draftId, { envMode: "worktree" });
    expect(store().getDraftSession(draftId)?.worktreeRepositories).toEqual(["/work/api"]);
    store().setDraftThreadContext(draftId, { worktreeRepositories: [] });
    expect(store().getDraftSession(draftId)?.worktreeRepositories).toEqual([]);

    store().setDraftThreadContext(draftId, { projectRef: otherProjectRef });
    expect(store().getDraftSession(draftId)?.checkoutPullRequest).toBeUndefined();
    expect(store().getDraftSession(draftId)?.worktreeRepositories).toBeUndefined();
  });

  it("persists the pull request and still restores drafts saved without one", async () => {
    vi.useFakeTimers();
    try {
      await useComposerDraftStore.persist.clearStorage();
      const legacyDraftId = DraftId.make("draft-before-checkout-links");
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      const persistedDraftThread = (id: ThreadId) => ({
        threadId: id,
        environmentId: TEST_ENVIRONMENT_ID,
        projectId,
        logicalProjectKey: scopedProjectKey(projectRef),
        createdAt: "2026-08-01T00:00:00.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: checkout.branch,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
        promotedTo: null,
      });
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 9,
        state: {
          draftsByThreadKey: {},
          draftThreadsByThreadKey: {
            [draftId]: {
              ...persistedDraftThread(threadId),
              checkoutPullRequest: checkout,
              worktreeRepositories: ["/work/api"],
            },
            [legacyDraftId]: persistedDraftThread(ThreadId.make("thread-legacy")),
          },
          logicalProjectDraftThreadKeyByLogicalProjectKey: {
            [scopedProjectKey(projectRef)]: draftId,
          },
        },
      } as never);
      await vi.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      expect(toLink()).toBe(url);
      const legacy = store().getDraftSession(legacyDraftId);
      expect(legacy).toMatchObject({ branch: checkout.branch });
      expect(checkoutPullRequestUrlToLink(legacy)).toBeNull();
      expect(
        partializeComposerDraftStoreState(store()).draftThreadsByThreadKey[draftId],
      ).toMatchObject({ checkoutPullRequest: checkout, worktreeRepositories: ["/work/api"] });
      expect(legacy).not.toHaveProperty("worktreeRepositories");
    } finally {
      await useComposerDraftStore.persist.clearStorage();
      vi.useRealTimers();
      resetComposerDraftStore();
    }
  });
});

describe("composerDraftStore checkout pull request", () => {
  const projectId = ProjectId.make("project-checkout");
  const projectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, projectId);
  const otherProjectRef = scopeProjectRef(TEST_ENVIRONMENT_ID, ProjectId.make("project-other"));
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

  it("is dropped when cleared or when the draft moves to another project", () => {
    store().setProjectDraftThreadId(projectRef, draftId, {
      threadId,
      branch: checkout.branch,
      checkoutPullRequest: checkout,
    });
    store().setDraftThreadContext(draftId, { checkoutPullRequest: null });
    expect(store().getDraftSession(draftId)?.checkoutPullRequest).toBeUndefined();

    store().setDraftThreadContext(draftId, { checkoutPullRequest: checkout });
    store().setDraftThreadContext(draftId, { projectRef: otherProjectRef });
    expect(store().getDraftSession(draftId)?.checkoutPullRequest).toBeUndefined();
  });

  it("persists the pull request and still restores drafts saved without one", async () => {
    vi.useFakeTimers();
    try {
      await useComposerDraftStore.persist.clearStorage();
      const legacyDraftId = DraftId.make("draft-before-checkout-links");
      const storage = useComposerDraftStore.persist.getOptions().storage;
      expect(storage).toBeDefined();
      const persistedDraftThread = (id: ThreadId) => ({
        threadId: id,
        environmentId: TEST_ENVIRONMENT_ID,
        projectId,
        logicalProjectKey: scopedProjectKey(projectRef),
        createdAt: "2026-08-01T00:00:00.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: checkout.branch,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
        promotedTo: null,
      });
      storage?.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
        version: 9,
        state: {
          draftsByThreadKey: {},
          draftThreadsByThreadKey: {
            [draftId]: { ...persistedDraftThread(threadId), checkoutPullRequest: checkout },
            [legacyDraftId]: persistedDraftThread(ThreadId.make("thread-legacy")),
          },
          logicalProjectDraftThreadKeyByLogicalProjectKey: {
            [scopedProjectKey(projectRef)]: draftId,
          },
        },
      } as never);
      await vi.advanceTimersByTimeAsync(300);

      await useComposerDraftStore.persist.rehydrate();

      expect(toLink()).toBe(url);
      const legacy = store().getDraftSession(legacyDraftId);
      expect(legacy).toMatchObject({ branch: checkout.branch });
      expect(checkoutPullRequestUrlToLink(legacy)).toBeNull();
      expect(
        partializeComposerDraftStoreState(store()).draftThreadsByThreadKey[draftId],
      ).toMatchObject({ checkoutPullRequest: checkout });
    } finally {
      await useComposerDraftStore.persist.clearStorage();
      vi.useRealTimers();
      resetComposerDraftStore();
    }
  });
});
