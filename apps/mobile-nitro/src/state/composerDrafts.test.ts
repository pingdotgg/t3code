import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

const {
  writeDocumentFile,
  readDocumentFile,
  showAlert,
  removeCacheFiles,
  keepCacheFiles,
  environmentClears,
  unreadableDraft,
  savedEditInput,
  setComposerModelSelection,
  selectThreadModel,
} = vi.hoisted(() => ({
  readDocumentFile: vi.fn(),
  unreadableDraft: {
    text: "Saved by another build",
    context: { version: 999 },
    newChatPicks: {
      attachments: [
        {
          id: "unread",
          kind: "file",
          path: "composer-attachments/unread.txt",
          name: "unread.txt",
          mimeType: "text/plain",
          sizeBytes: 1,
          width: 0,
          height: 0,
          thumbnailPath: "",
        },
      ],
    },
  },
  removeCacheFiles: vi.fn(async (_path: string) => {}),
  keepCacheFiles: vi.fn(async (_paths: ReadonlyArray<string>) => {}),
  showAlert: vi.fn(async () => -1),
  writeDocumentFile: vi.fn(async (_name: string, _contents: string) => {}),
  environmentClears: [] as Array<(environmentId: string) => Promise<void> | void>,
  savedEditInput: { current: undefined as unknown },
  setComposerModelSelection: vi.fn(),
  selectThreadModel: vi.fn(),
}));

vi.mock("../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: (clear: (environmentId: string) => Promise<void> | void) =>
    environmentClears.push(clear),
}));

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
  t3Platform: () => ({
    readDocumentFile,
    writeDocumentFile,
    removeCacheFiles,
    keepCacheFiles,
  }),
}));
vi.mock("../ui/uikit.ts", () => ({ showAlert }));
vi.mock("../platform/startupTrace.ts", () => ({ whenLaunchSettled: async () => {} }));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const savedNewChat = (text: string, id: string) => ({
  text,
  newChatPicks: {
    modelSelection: { instanceId: "codex", model: id },
    attachments: [
      {
        id,
        kind: "file" as const,
        path: `composer-attachments/${id}.txt`,
        name: `${id}.txt`,
        mimeType: "text/plain",
        sizeBytes: 1,
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
  },
});
const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const savedDocument = JSON.stringify({
  version: 1,
  unreadableDrafts: [{ key: "recovered:chat", draft: savedNewChat("Recovered", "old") }],
  drafts: {
    "recovered:chat": savedNewChat("Typed since", "new"),
    "env:idle~queued-edit~run-1": {
      text: "Unsaved edit [notes.txt](t3-context://v1/file/att-1)",
    },
    "env:stale": {
      text: "",
      context: { version: 1, records: [threadContextRecord(ref, "Build")] },
    },
    "env:stale~queued-edit~run-3": { text: "Recovered over a deleted mention" },
    "env:typing": { text: "Unsent draft" },
    "unread:thread": unreadableDraft,
    "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
  },
});
readDocumentFile.mockResolvedValue(savedDocument);

const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  flushComposerDrafts,
  forgetNewChatTarget,
  keepUnsentMessage,
  readComposerDraft,
  setComposerDraftFiles,
  restoreComposerDraft,
  setComposerDraftText,
  setNewChatTarget,
  waitForComposerDraftsLoaded,
} = await import("./composerDrafts.ts");

it("moves saved drafts' files out of the cache, and tries again after a failed copy", async () => {
  // Written by a build that left them in the cache, one of them in a draft this build cannot read.
  let resolveRead!: (raw: string) => void;
  readDocumentFile.mockImplementationOnce(
    () => new Promise<string>((resolve) => (resolveRead = resolve)),
  );
  setComposerDraftText("env:text", "typed before load");
  setComposerDraftFiles("env:files", EnvironmentId.make("env"), [
    savedNewChat("", "new-file").newChatPicks.attachments[0]!,
  ]);
  // A photo sent without text, then a typed message sent.
  setComposerDraftFiles("env:sent-photo", EnvironmentId.make("env"), [
    savedNewChat("", "sent-photo").newChatPicks.attachments[0]!,
  ]);
  clearComposerDraft("env:sent-photo");
  setComposerDraftFiles("env:sent-photo", EnvironmentId.make("env"), []);
  setComposerDraftText("env:sent-text", "quick");
  clearComposerDraft("env:sent-text");
  // A queued message's edit, opened and cancelled.
  setComposerDraftText("env:cancelled~queued-edit~run-4", "Queued message");
  clearComposerDraft("env:cancelled~queued-edit~run-4");
  const preLoadTarget = {
    threadId: ThreadId.make("forgotten"),
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  setNewChatTarget(preLoadTarget, { attachments: [] });
  forgetNewChatTarget("env:forgotten");
  const preLoadKeptTarget = {
    ...preLoadTarget,
    threadId: ThreadId.make("kept-before-load"),
  };
  setNewChatTarget(preLoadKeptTarget, { attachments: [] });
  const raceDocument = JSON.parse(savedDocument);
  raceDocument.drafts["env:text"] = {
    text: "saved text",
    files: {
      environmentId: "env",
      attachments: [savedNewChat("", "old-text").newChatPicks.attachments[0]],
    },
  };
  raceDocument.drafts["env:files"] = {
    text: "saved text",
    context: { version: 1, records: [] },
    files: {
      environmentId: "env",
      attachments: [savedNewChat("", "old-file").newChatPicks.attachments[0]],
    },
  };
  const unseen = {
    text: "saved text",
    context: { version: 1, records: [threadContextRecord(ref, "Saved")] },
  };
  raceDocument.drafts["env:sent-photo"] = unseen;
  raceDocument.drafts["env:sent-text"] = unseen;
  raceDocument.drafts["env:cancelled~queued-edit~run-4"] = { text: "Old edit" };
  raceDocument.drafts["env:forgotten"] = {
    ...savedNewChat("saved new chat", "forgotten-old"),
    newChat: preLoadTarget,
  };
  raceDocument.drafts["env:kept-before-load"] = {
    ...savedNewChat("saved kept new chat", "kept-old"),
    newChat: preLoadKeptTarget,
  };
  resolveRead(JSON.stringify(raceDocument));
  await waitForComposerDraftsLoaded();
  expect(readComposerDraft("env:text")).toMatchObject({
    text: "typed before load",
    files: { attachments: [{ id: "old-text" }] },
  });
  expect(readComposerDraft("env:files")).toMatchObject({
    text: "saved text",
    files: { attachments: [{ id: "new-file" }, { id: "old-file" }] },
  });
  for (const key of ["env:sent-photo", "env:sent-text"]) {
    expect(readComposerDraft(key)).toEqual({
      text: "saved text",
      records: [threadContextRecord(ref, "Saved")],
    });
  }
  expect(readComposerDraft("env:forgotten")).toEqual({ text: "saved new chat", records: [] });
  expect(readComposerDraft("env:kept-before-load")).toMatchObject({
    text: "saved kept new chat",
    newChatFromCache: true,
    newChatPicks: { attachments: [{ id: "kept-old" }] },
  });
  // One copy for the readable drafts and one for the draft this build cannot read.
  await new Promise<void>((resolve) => {
    const copied = () => keepCacheFiles.mock.calls.length >= 2 && resolve();
    keepCacheFiles.mockImplementation(async () => void queueMicrotask(copied));
    copied();
  });
  expect(keepCacheFiles.mock.calls.flatMap(([paths]) => paths).sort()).toEqual([
    "composer-attachments/kept-old.txt",
    "composer-attachments/new-file.txt",
    "composer-attachments/new.txt",
    "composer-attachments/old-file.txt",
    "composer-attachments/old-text.txt",
    "composer-attachments/old.txt",
    "composer-attachments/unread.txt",
  ]);

  const target = {
    threadId: ThreadId.make("kept"),
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  keepCacheFiles.mockClear();
  keepCacheFiles.mockRejectedValueOnce(new Error("disk full"));
  const { attachments } = savedNewChat("", "picked").newChatPicks;
  for (const _attempt of ["fails", "works", "is done"]) {
    setNewChatTarget(target, { attachments: [{ ...attachments[0]!, kind: "file" }] });
    await flushComposerDrafts();
  }
  expect(keepCacheFiles.mock.calls).toEqual([
    [["composer-attachments/picked.txt"]],
    [["composer-attachments/picked.txt"]],
  ]);
  expect(writeDocumentFile).toHaveBeenCalled();
  for (const call of writeDocumentFile.mock.calls) {
    expect(JSON.stringify(call)).not.toContain("Old edit");
  }
});

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps the follow-up typed while a failed send was pending", () => {
  setComposerDraftText("pending", "Check the build");
  clearComposerDraft("pending");
  setComposerDraftText("pending", "Also check the logs");

  restoreComposerDraft("pending", "Check the build", []);

  expect(readComposerDraft("pending").text).toBe("Check the build\n\nAlso check the logs");
});

it("returns an edit left open at quit to its thread's composer only when that is empty", async () => {
  await waitForComposerDraftsLoaded();

  // The queued message keeps its attachment, so its chip stays behind.
  expect(readComposerDraft("env:idle").text).toBe("Unsaved edit ");
  expect(readComposerDraft("env:idle~queued-edit~run-1").text).toBe("");
  expect(readComposerDraft("env:stale").text).toBe("Recovered over a deleted mention");
  expect(readComposerDraft("env:typing").text).toBe("Unsent draft");
  expect(readComposerDraft("env:typing~queued-edit~run-2").text).toBe("");
});

it("writes an edit at once when the app leaves the foreground", async () => {
  setComposerDraftText("env:backgrounded", "Pasted just now");
  await flushComposerDrafts();
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("Pasted just now");
});

// regression: #69749 text typed while storage was full was lost without a word
it("warns once while drafts cannot be saved, and saves them when the app leaves", async () => {
  writeDocumentFile.mockRejectedValueOnce(new Error("disk full"));
  writeDocumentFile.mockRejectedValueOnce(new Error("disk full"));
  setComposerDraftText("env:full", "Typed while full");
  await flushComposerDrafts();
  await flushComposerDrafts();
  await vi.waitFor(() => expect(showAlert).toHaveBeenCalledOnce());
  await flushComposerDrafts();
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("Typed while full");
  expect(showAlert).toHaveBeenCalledOnce();
});

it("merges a draft it can read again into the new chat typed since, files included", async () => {
  await waitForComposerDraftsLoaded();
  expect(readComposerDraft("recovered:chat")).toMatchObject({
    text: "Recovered\n\nTyped since",
    newChatPicks: {
      modelSelection: { model: "new" },
      attachments: [{ id: "new" }, { id: "old" }],
    },
  });
});

it("keeps a draft it cannot read beside the one typed since, until its environment goes", async () => {
  const savedDocument = async () => {
    await flushComposerDrafts();
    return JSON.parse(writeDocumentFile.mock.lastCall![1]);
  };
  setComposerDraftText("unread:thread", "Typed over it");
  expect(await savedDocument()).toMatchObject({
    drafts: { "env:typing": { text: "Unsent draft" }, "unread:thread": { text: "Typed over it" } },
    unreadableDrafts: [{ key: "unread:thread", draft: unreadableDraft }],
  });

  for (const clear of environmentClears) await clear("unread");
  expect((await savedDocument()).unreadableDrafts).toBeUndefined();
});

it("keeps sent messages in the file, ahead of the next text, until they have left", async () => {
  const savedText = async () => {
    await flushComposerDrafts();
    return JSON.parse(writeDocumentFile.mock.lastCall![1]).drafts["env:sending"].text;
  };
  setComposerDraftText("env:sending", "Fix the login");
  const firstSent = keepUnsentMessage("env:sending", "Fix the login", []);
  clearComposerDraft("env:sending");
  expect(await savedText()).toBe("Fix the login");

  const secondSent = keepUnsentMessage("env:sending", "Fix the logout", []);
  setComposerDraftText("env:sending", "Update the docs");
  expect(await savedText()).toBe("Fix the login\n\nFix the logout\n\nUpdate the docs");

  firstSent();
  secondSent();
  expect(await savedText()).toBe("Update the docs");
});

it("drops a removed environment's unsent new chat, picks and files included", async () => {
  const target = {
    environmentId: EnvironmentId.make("removed"),
    threadId: ThreadId.make("unsent"),
    projectId: ProjectId.make("project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  const photo = {
    id: "photo",
    path: "composer-attachments/photo.png",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 10,
    kind: "image" as const,
    width: 1,
    height: 1,
    thumbnailPath: "composer-attachments/thumbnail.png",
  };
  setNewChatTarget(target, { attachments: [photo] });
  keepUnsentMessage("removed:waiting", "Fix the login", []);
  await flushComposerDrafts();
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("removed:unsent");
  expect(writeDocumentFile.mock.lastCall?.[1]).toContain("removed:waiting");

  for (const clear of environmentClears) await clear("removed");
  await flushComposerDrafts();
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.path);
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.thumbnailPath);
  expect(readComposerDraft("removed:unsent")).toEqual({ text: "", records: [] });
  expect(writeDocumentFile.mock.lastCall?.[1]).not.toContain("removed:");
});

vi.mock("../features/notifications/pushRegistration.ts", () => ({}));
vi.mock("../features/voice/voiceSession.ts", () => ({ globalVoiceSession: { cancel: vi.fn() } }));
vi.mock("../i18n/messages.ts", () => ({ m: (message: string) => message }));
vi.mock("./environments.ts", () => ({
  environmentCatalog: {
    catalogValueAtom: Atom.make({ entries: new Map([["destination", { enabled: true }]]) }),
  },
}));
vi.mock("./composerAttachments.ts", () => ({
  attachmentImportKeysAtom: Atom.make([]),
  draftAttachmentKeysAtom: Atom.make([]),
  clearDraftAttachments: vi.fn(),
  draftImportsPending: () => false,
  draftPastePending: () => false,
  moveDraftAttachments: vi.fn(),
  moveDraftImports: vi.fn(),
  readDraftAttachments: () => [],
  uploadAttachmentsForSend: async () => ({ _tag: "Ready", references: [] }),
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: {
    threadRefsAtom: Atom.make([ref]),
    quietThreadShellAtom: () => shell,
  },
  setComposerModelSelection,
  selectThreadModel,
  threadEnvironment: {
    snapshotAtom: () => Atom.make(null),
    editQueuedRun: {
      run: (_: unknown, { input }: { input: unknown }) =>
        Effect.sync(() => {
          savedEditInput.current = input;
        }),
    },
  },
  environmentThreadDetails: {
    statusAtom: () => Atom.make("live"),
    quietThreadAtom: () => detail,
  },
}));

const runId = RunId.make("queued");
const detail = Atom.make({ projection: { runs: [{ id: runId, status: "queued" }] } }).pipe(
  Atom.keepAlive,
);

// Loading these inside a test would count their whole module graph against its timeout.
const { appAtomRegistry } = await import("./registry.ts");
const {
  beginQueuedRunEdit,
  composerDraftKey,
  installMovedThreadDrafts,
  saveQueuedRunEdit,
  selectComposerModel,
} = await import("./threadRun.ts");
const {
  addReviewComment,
  pendingReviewCommentsAtom,
  takeReviewComments,
  waitForReviewCommentsLoaded,
} = await import("./reviewComments.ts");

it("keeps a queued message's existing mention when the run starts during the edit", () => {
  const record = threadContextRecord({ ...ref, threadId: ThreadId.make("other") }, "Release");
  const text = `Read ${formatComposerContextReference(record)}`;
  const target = { ...ref, threadId: ThreadId.make("queued-thread") };
  const threadKey = composerDraftKey(target);
  beginQueuedRunEdit(target, {
    runId,
    messageId: MessageId.make("message"),
    originalText: text,
    existingAttachments: [],
    context: { version: 1, records: [record] },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    followsThreadSelection: true,
  });
  const revised = `${text} and summarize`;
  setComposerDraftText(composerDraftKey(target), revised);
  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "running" }] } });

  expect(composerDraftKey(target)).toBe(threadKey);
  expect(readComposerDraft(threadKey).text).toBe(revised);
  expect(composerDraftContext(threadKey, revised)).toEqual([record]);
});

const shell = Atom.make<{ handoff: (typeof ref & { state: "departed" }) | null }>({
  handoff: null,
});

it("moves the unsent review note with the draft to the other machine", async () => {
  await Promise.all([waitForComposerDraftsLoaded(), waitForReviewCommentsLoaded()]);
  const to = { environmentId: EnvironmentId.make("destination"), threadId: ThreadId.make("moved") };
  const stop = installMovedThreadDrafts();
  try {
    setComposerDraftText("env:thread", "Please fix this");
    const target = {
      sectionId: "git:working-tree",
      sectionTitle: "Working tree",
      filePath: "src/main.ts",
      startIndex: 0,
      endIndex: 0,
      lines: [
        {
          change: "add",
          oldLineNumber: null,
          newLineNumber: 7,
          oldPosition: 7,
          newPosition: 7,
          content: "return 4;",
        },
      ],
    } as const;
    expect(addReviewComment(ref, target, "Use the retry limit")).toBe(true);
    const [note] = appAtomRegistry.get(pendingReviewCommentsAtom(ref));
    expect(note?.record.text).toBe("Use the retry limit");
    expect(appAtomRegistry.get(pendingReviewCommentsAtom(to))).toEqual([]);

    appAtomRegistry.set(shell, { handoff: { state: "departed", ...to } });
    const text = readComposerDraft("destination:moved").text;
    expect(text).toBe("Please fix this");
    const message = takeReviewComments(to, text);
    expect(message.context?.records).toEqual([note!.record]);
    expect(message.text).toContain(note!.reference);
    message.commit();
  } finally {
    stop();
  }
});

const threadModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const pickedModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const beginModelEdit = (threadId: string) => {
  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "queued" }] } });
  const target = { environmentId: ref.environmentId, threadId: ThreadId.make(threadId) };
  beginQueuedRunEdit(target, {
    runId,
    messageId: MessageId.make("message"),
    originalText: "original",
    existingAttachments: [],
    modelSelection: threadModel,
    followsThreadSelection: true,
  });
  return target;
};

it("keeps a changed edit when another queued message asks to be edited", () => {
  const target = beginModelEdit("edit-switch");
  const draftKey = composerDraftKey(target);
  setComposerDraftText(draftKey, "changed");

  beginQueuedRunEdit(target, {
    runId: RunId.make("another-run"),
    messageId: MessageId.make("another-message"),
    originalText: "second",
    existingAttachments: [],
    modelSelection: threadModel,
    followsThreadSelection: true,
  });

  expect(composerDraftKey(target)).toBe(draftKey);
  expect(readComposerDraft(draftKey).text).toBe("changed");
});

it("saves a model picked in a queued edit on the message, not the thread", async () => {
  const target = beginModelEdit("model-save");
  expect(await saveQueuedRunEdit(target, "changed", [], [])).toBeNull();
  expect(savedEditInput.current).not.toHaveProperty("modelSelection");

  beginModelEdit("model-save");
  selectComposerModel(target, pickedModel);
  expect(await saveQueuedRunEdit(target, "changed", [], [])).toBeNull();
  expect(savedEditInput.current).toMatchObject({ modelSelection: pickedModel });
  expect(selectThreadModel).not.toHaveBeenCalled();
});

it("returns the picked model with the edit's text when the run starts", () => {
  const target = beginModelEdit("model-recovery");
  selectComposerModel(target, pickedModel);
  setComposerDraftText(composerDraftKey(target), "changed");

  appAtomRegistry.set(detail, { projection: { runs: [{ id: runId, status: "running" }] } });
  expect(setComposerModelSelection).toHaveBeenCalledWith(target, pickedModel);
});
