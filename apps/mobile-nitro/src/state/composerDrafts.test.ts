import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { writeCacheFile, removeCacheFiles, environmentClears } = vi.hoisted(() => ({
  removeCacheFiles: vi.fn(async (_path: string) => {}),
  writeCacheFile: vi.fn(async (_name: string, _contents: string) => {}),
  environmentClears: [] as Array<(environmentId: string) => Promise<void> | void>,
}));

vi.mock("../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: (clear: (environmentId: string) => Promise<void> | void) =>
    environmentClears.push(clear),
}));

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
  t3Platform: () => ({
    readCacheFile: async () =>
      JSON.stringify({
        version: 1,
        drafts: {
          "env:idle~queued-edit~run-1": {
            text: "Unsaved edit [notes.txt](t3-context://v1/file/att-1)",
          },
          "env:stale": {
            text: "",
            context: { version: 1, records: [threadContextRecord(ref, "Build")] },
          },
          "env:stale~queued-edit~run-3": { text: "Recovered over a deleted mention" },
          "env:typing": { text: "Unsent draft" },
          "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
        },
      }),
    writeCacheFile,
    removeCacheFiles,
  }),
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  flushComposerDrafts,
  keepUnsentMessage,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
  setNewChatTarget,
  waitForComposerDraftsLoaded,
} = await import("./composerDrafts.ts");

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
  expect(writeCacheFile.mock.lastCall?.[1]).toContain("Pasted just now");
});

it("coalesces debounced drafts queued behind a blocked write", async () => {
  await flushComposerDrafts();
  vi.useFakeTimers();
  try {
    writeCacheFile.mockClear();
    const barrier = Promise.withResolvers<void>();
    writeCacheFile.mockImplementationOnce(async () => barrier.promise);
    setComposerDraftText("env:coalescing", "A");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:coalescing", "B");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:coalescing", "C");
    await vi.advanceTimersByTimeAsync(300);
    barrier.resolve();
    await flushComposerDrafts();
    expect(
      writeCacheFile.mock.calls.map(([, raw]) => JSON.parse(raw).drafts["env:coalescing"].text),
    ).toEqual(["A", "C"]);
  } finally {
    vi.useRealTimers();
  }
});

it("persists edits made during a coalesced write", async () => {
  await flushComposerDrafts();
  vi.useFakeTimers();
  try {
    writeCacheFile.mockClear();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    writeCacheFile
      .mockImplementationOnce(async () => first.promise)
      .mockImplementationOnce(async () => {
        secondStarted.resolve();
        await second.promise;
      });
    setComposerDraftText("env:during-write", "A");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:during-write", "B");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:during-write", "C");
    await vi.advanceTimersByTimeAsync(300);
    first.resolve();
    await secondStarted.promise;
    setComposerDraftText("env:during-write", "D");
    await vi.advanceTimersByTimeAsync(300);
    second.resolve();
    await flushComposerDrafts();
    expect(
      writeCacheFile.mock.calls.map(([, raw]) => JSON.parse(raw).drafts["env:during-write"].text),
    ).toEqual(["A", "C", "D"]);
  } finally {
    vi.useRealTimers();
  }
});

it("retries a failed coalesced save when flushed", async () => {
  await flushComposerDrafts();
  vi.useFakeTimers();
  try {
    writeCacheFile.mockClear();
    const first = Promise.withResolvers<void>();
    let persisted = "";
    writeCacheFile
      .mockImplementationOnce(async (_name, raw) => {
        await first.promise;
        persisted = raw;
      })
      .mockImplementationOnce(async () => {
        throw new Error("storage unavailable");
      })
      .mockImplementationOnce(async (_name, raw) => {
        persisted = raw;
      });
    setComposerDraftText("env:retry", "A");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:retry", "B");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:retry", "C");
    await vi.advanceTimersByTimeAsync(300);
    first.resolve();
    await flushComposerDrafts();
    expect(
      writeCacheFile.mock.calls.map(([, raw]) => JSON.parse(raw).drafts["env:retry"].text),
    ).toEqual(["A", "C", "C"]);
    expect(JSON.parse(persisted).drafts["env:retry"].text).toBe("C");
  } finally {
    vi.useRealTimers();
  }
});

it("retains a failed flush for a later retry", async () => {
  await flushComposerDrafts();
  writeCacheFile.mockClear();
  let persisted = "";
  writeCacheFile
    .mockImplementationOnce(async () => {
      throw new Error("storage unavailable");
    })
    .mockImplementationOnce(async () => {
      throw new Error("storage unavailable");
    })
    .mockImplementationOnce(async (_name, raw) => {
      persisted = raw;
    });
  setComposerDraftText("env:failed-flush", "Keep this draft");
  await flushComposerDrafts();
  expect(writeCacheFile).toHaveBeenCalledTimes(2);
  await flushComposerDrafts();
  expect(writeCacheFile).toHaveBeenCalledTimes(3);
  expect(JSON.parse(persisted).drafts["env:failed-flush"].text).toBe("Keep this draft");
});

it("keeps an explicit flush between queued debounced writes", async () => {
  await flushComposerDrafts();
  vi.useFakeTimers();
  try {
    writeCacheFile.mockClear();
    const first = Promise.withResolvers<void>();
    writeCacheFile.mockImplementationOnce(async () => first.promise);
    setComposerDraftText("env:flush-boundary", "A");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:flush-boundary", "B");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:flush-boundary", "C");
    const flush = flushComposerDrafts();
    setComposerDraftText("env:flush-boundary", "D");
    await vi.advanceTimersByTimeAsync(300);
    setComposerDraftText("env:flush-boundary", "E");
    await vi.advanceTimersByTimeAsync(300);
    first.resolve();
    await flush;
    await flushComposerDrafts();
    expect(
      writeCacheFile.mock.calls.map(([, raw]) => JSON.parse(raw).drafts["env:flush-boundary"].text),
    ).toEqual(["A", "E", "E", "E"]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps sent messages in the file, ahead of the next text, until they have left", async () => {
  const savedText = async () => {
    await flushComposerDrafts();
    return JSON.parse(writeCacheFile.mock.lastCall![1]).drafts["env:sending"].text;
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
  expect(writeCacheFile.mock.lastCall?.[1]).toContain("removed:unsent");
  expect(writeCacheFile.mock.lastCall?.[1]).toContain("removed:waiting");

  for (const clear of environmentClears) await clear("removed");
  await flushComposerDrafts();
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.path);
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.thumbnailPath);
  expect(readComposerDraft("removed:unsent")).toEqual({ text: "", records: [] });
  expect(writeCacheFile.mock.lastCall?.[1]).not.toContain("removed:");
});

vi.mock("../features/notifications/pushRegistration.ts", () => ({}));
vi.mock("../features/voice/voiceSession.ts", () => ({ globalVoiceSession: { cancel: vi.fn() } }));
vi.mock("../i18n/messages.ts", () => ({}));
vi.mock("./environments.ts", () => ({
  environmentCatalog: {
    catalogValueAtom: Atom.make({ entries: new Map([["destination", { enabled: true }]]) }),
  },
}));
vi.mock("./composerAttachments.ts", () => ({
  draftAttachmentKeysAtom: Atom.make([]),
  clearDraftAttachments: vi.fn(),
  moveDraftAttachments: vi.fn(),
  readDraftAttachments: () => [],
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: {
    threadRefsAtom: Atom.make([ref]),
    quietThreadShellAtom: () => shell,
  },
  threadEnvironment: { snapshotAtom: () => Atom.make(null) },
  environmentThreadDetails: {
    statusAtom: () => Atom.make("live"),
    quietThreadAtom: () => detail,
  },
}));

const runId = RunId.make("queued");
const detail = Atom.make({ projection: { runs: [{ id: runId, status: "queued" }] } }).pipe(
  Atom.keepAlive,
);

it("keeps a queued message's existing mention when the run starts during the edit", async () => {
  const { appAtomRegistry } = await import("./registry.ts");
  const { beginQueuedRunEdit, composerDraftKey } = await import("./threadRun.ts");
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
  const { appAtomRegistry } = await import("./registry.ts");
  const { installMovedThreadDrafts } = await import("./threadRun.ts");
  const {
    addReviewComment,
    pendingReviewCommentsAtom,
    takeReviewComments,
    waitForReviewCommentsLoaded,
  } = await import("./reviewComments.ts");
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
