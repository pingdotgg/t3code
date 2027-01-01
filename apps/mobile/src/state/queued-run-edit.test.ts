import { describe, expect, it, vi } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ComposerContextId,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { appAtomRegistry } from "./atom-registry";
import { startComposerDraftOperation } from "./composerDraftOperations";
import {
  beginQueuedRunEdit,
  getQueuedRunEdit,
  observeQueuedRunEditUsageLimit,
  queuedEditDisplayModelSelection,
  queuedEditDraftKey,
  recordQueuedRunEditModelPick,
  resolveQueuedEditPayload,
  shouldSendQueuedEditModelSelection,
  type QueuedRunEdit,
} from "./queued-run-edit";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  setComposerDraftText,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./session", () => ({ readEnvironmentScope: () => false }));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) },
  threadEnvironment: { setModelSelection: {} },
}));

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

const image = (id: string): ChatAttachment => ({
  type: "image",
  id: ChatAttachmentId.make(id),
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 10,
});

function edit(attachments: ReadonlyArray<ChatAttachment>): QueuedRunEdit {
  return {
    runId: RunId.make("run-1"),
    messageId: MessageId.make("message-1"),
    originalText: "original",
    existingAttachments: attachments,
  };
}

function record(attachment: ChatAttachment, index: number): ComposerContextRecord {
  const binding = {
    version: 1,
    contextId: ComposerContextId.make(`ctx-${index}`),
    label: attachment.name,
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  } as const;
  return attachment.type === "image" ? { ...binding, kind: "image" } : { ...binding, kind: "file" };
}

it("pins an explicitly reselected original model for a usage-limit-following edit", () => {
  const threadKey = "thread-model-repick";
  const original: ModelSelection = {
    instanceId: ProviderInstanceId.make("provider"),
    model: "model-a",
  };
  const queuedEdit = {
    ...edit([]),
    followsThreadSelectionOnUsageLimit: true,
    modelSelection: original,
  };
  beginQueuedRunEdit(
    threadKey,
    queuedEdit,
    Atom.make([{ id: queuedEdit.runId, status: "queued" }]),
  );

  recordQueuedRunEditModelPick(threadKey);

  expect(getQueuedRunEdit(threadKey)?.modelSelectionPicked).toBe(true);
  expect(
    shouldSendQueuedEditModelSelection({
      followsThreadSelectionOnUsageLimit: true,
      hasModelSelection: true,
      modelSelectionChanged: false,
      modelSelectionPicked: getQueuedRunEdit(threadKey)?.modelSelectionPicked,
    }),
  ).toBe(true);
});

it("updates an open usage-limit-following edit when the marker arrives without overriding a pick", () => {
  const threadKey = "thread-model-observed";
  const original: ModelSelection = {
    instanceId: ProviderInstanceId.make("provider"),
    model: "model-a",
  };
  const queuedEdit = {
    ...edit([]),
    followsThreadSelectionOnUsageLimit: true,
    modelSelection: original,
  };
  beginQueuedRunEdit(
    threadKey,
    queuedEdit,
    Atom.make([{ id: queuedEdit.runId, status: "queued" }]),
  );

  observeQueuedRunEditUsageLimit(threadKey);
  expect(getQueuedRunEdit(threadKey)).toMatchObject({
    usageLimitObserved: true,
    modelSelection: original,
  });
  expect(
    getComposerDraftSnapshot(queuedEditDraftKey(threadKey, queuedEdit.runId)).modelSelection,
  ).toEqual(original);

  const pickedThreadKey = "thread-model-observed-picked";
  beginQueuedRunEdit(
    pickedThreadKey,
    { ...queuedEdit, runId: RunId.make("run-picked") },
    Atom.make([{ id: RunId.make("run-picked"), status: "queued" }]),
  );
  recordQueuedRunEditModelPick(pickedThreadKey);
  observeQueuedRunEditUsageLimit(pickedThreadKey);
  expect(getQueuedRunEdit(pickedThreadKey)).toMatchObject({
    usageLimitObserved: true,
    modelSelection: original,
    modelSelectionPicked: true,
  });
});

it("keeps usage-limit follow intent for text-only edits and pins changed or explicit picks", () => {
  const base = {
    followsThreadSelectionOnUsageLimit: true,
    hasModelSelection: true,
    modelSelectionChanged: false,
  };
  expect(shouldSendQueuedEditModelSelection(base)).toBe(false);
  expect(shouldSendQueuedEditModelSelection({ ...base, modelSelectionChanged: true })).toBe(true);
  expect(shouldSendQueuedEditModelSelection({ ...base, modelSelectionPicked: true })).toBe(true);
});

it("displays the live thread model after observation while preserving an explicit pick", () => {
  const modelA: ModelSelection = {
    instanceId: ProviderInstanceId.make("provider"),
    model: "model-a",
  };
  const modelB = { ...modelA, model: "model-b" };
  const queuedEdit = {
    ...edit([]),
    followsThreadSelectionOnUsageLimit: true,
    modelSelection: modelA,
  };
  expect(
    queuedEditDisplayModelSelection({
      edit: queuedEdit,
      usageLimitObserved: false,
      draftModelSelection: modelA,
      threadModelSelection: modelB,
    }),
  ).toEqual(modelA);
  expect(
    queuedEditDisplayModelSelection({
      edit: { ...queuedEdit, usageLimitObserved: true },
      usageLimitObserved: true,
      draftModelSelection: modelA,
      threadModelSelection: modelB,
    }),
  ).toEqual(modelB);
  expect(
    queuedEditDisplayModelSelection({
      edit: { ...queuedEdit, modelSelectionPicked: true, usageLimitObserved: true },
      usageLimitObserved: true,
      draftModelSelection: modelA,
      threadModelSelection: modelB,
    }),
  ).toEqual(modelA);
});

function context(attachmentIds: ReadonlyArray<string>): OrchestrationMessageContext {
  return { version: 1, records: attachmentIds.map((id, index) => record(image(id), index)) };
}

describe("resolveQueuedEditPayload", () => {
  it("resends the kept server attachments ahead of the newly uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: undefined,
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept", "uploaded"]);
  });

  it("rebinds context records from the draft's ids to the uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([]),
      draftContext: context(["draft-1"]),
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.context?.records).toEqual([
      expect.objectContaining({ attachmentId: "uploaded" }),
    ]);
  });

  it("drops the record of an attachment the user removed", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: context(["kept", "gone"]),
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept"]);
    expect(payload.context?.records).toEqual([expect.objectContaining({ attachmentId: "kept" })]);
  });

  it("sends an empty context when the user removed the message's only record", () => {
    const notes: ChatAttachment = { ...image("notes"), type: "file", mimeType: "text/plain" };
    const chip = record(notes, 0);
    const originalText = `Summarize ${formatComposerContextReference(chip)}`;
    const payload = resolveQueuedEditPayload({
      edit: { ...edit([notes]), originalText, context: { version: 1, records: [chip] } },
      draftContext: undefined,
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments).toEqual([]);
    expect(payload.context).toEqual({ version: 1, records: [] });
  });
});

describe("beginQueuedRunEdit", () => {
  it("keeps a changed edit when another queued message asks to be edited", () => {
    const threadKey = "env-switch:thread-changed";
    const first = edit([]);
    const second = { ...edit([]), runId: RunId.make("run-2"), originalText: "second" };
    const runs = Atom.make([
      { id: first.runId, status: "queued" },
      { id: second.runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, first, runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, first.runId), "changed");

    beginQueuedRunEdit(threadKey, second, runs);

    expect(getQueuedRunEdit(threadKey)?.runId).toBe(first.runId);
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, first.runId)).text).toBe(
      "changed",
    );
  });

  it("silently drops an untouched edit when its run starts", () => {
    const threadKey = "env-exit:thread-untouched";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
  });

  it("silently drops a model-equivalent edit when empty options normalize away", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-empty-model-options";
    const runId = RunId.make("run-1");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    };
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, { ...edit([]), modelSelection }, runs);
    updateComposerDraftSettings(queuedEditDraftKey(threadKey, runId), {
      modelSelection: { ...modelSelection, options: [] },
    });

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
  });

  it("recovers changed text into an empty thread draft", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-changed-recover";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "revised");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("revised");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started. Your edit is back in the composer.",
    );
  });

  it("keeps an edit whose only change is an image still importing, and the image follows", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-importing";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    const paste = startComposerDraftOperation(queuedEditDraftKey(threadKey, runId));
    paste.startAttachmentImport();

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getComposerDraftSnapshot(threadKey).text).toBe("original");
    expect(paste.signal.aborted).toBe(false);
    expect(paste.draftKey()).toBe(threadKey);
    paste.finish();
  });

  it("ends a changed edit when its run starts, without the thread's composer mounted", () => {
    const threadKey = "env-exit:thread-exit";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "changed");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("other work");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started, so the edit was discarded.",
    );
  });
});
