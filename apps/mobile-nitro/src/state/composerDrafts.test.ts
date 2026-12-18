import { EnvironmentId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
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
  t3Platform: () => ({
    readCacheFile: async () =>
      JSON.stringify({
        version: 1,
        drafts: {
          "env:idle~queued-edit~run-1": {
            text: "Unsaved edit [notes.txt](t3-context://v1/file/att-1)",
          },
          "env:typing": { text: "Unsent draft" },
          "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
        },
      }),
    writeCacheFile,
    removeCacheFiles,
  }),
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  flushComposerDrafts,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
  setNewChatTarget,
  waitForComposerDraftsLoaded,
} = await import("./composerDrafts.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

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
  expect(readComposerDraft("env:typing").text).toBe("Unsent draft");
  expect(readComposerDraft("env:typing~queued-edit~run-2").text).toBe("");
});

it("writes an edit at once when the app leaves the foreground", async () => {
  setComposerDraftText("env:backgrounded", "Pasted just now");
  await flushComposerDrafts();
  expect(writeCacheFile.mock.lastCall?.[1]).toContain("Pasted just now");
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
  await flushComposerDrafts();
  expect(writeCacheFile.mock.lastCall?.[1]).toContain("removed:unsent");

  for (const clear of environmentClears) await clear("removed");
  await flushComposerDrafts();
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.path);
  expect(removeCacheFiles).toHaveBeenCalledWith(photo.thumbnailPath);
  expect(readComposerDraft("removed:unsent")).toEqual({ text: "", records: [] });
  expect(writeCacheFile.mock.lastCall?.[1]).not.toContain("removed:unsent");
});

it("preserves saved drafts and appends expired answers when a failed read recovers", async () => {
  const mention = threadContextRecord(ref, "Build");
  const saved = {
    text: `Check ${formatComposerContextReference(mention)}`,
    context: { version: 1, records: [mention] },
  };
  const original = { "env:first": saved, untouched: { text: "Keep me" } };
  let file = JSON.stringify({ version: 1, drafts: original });
  let readable = false;
  vi.useFakeTimers();
  vi.resetModules();
  vi.doMock("../connection/environmentOwnedData.ts", () => ({
    clearWhenEnvironmentRemoved: () => {},
  }));
  vi.doMock("../platform/native.ts", () => ({
    t3Platform: () => ({
      readCacheFile: async () => {
        if (!readable) throw new Error("Read failed");
        return file;
      },
      writeCacheFile: async (_path: string, contents: string) => {
        file = contents;
      },
      removeCacheFiles: async () => {},
    }),
  }));
  try {
    const drafts = await import("./composerDrafts.ts");
    vi.doMock("./threads.ts", () => ({}));
    vi.doMock("../features/thread/Composer.tsx", () => ({
      queueComposerDraft: (target: typeof ref, text: string) =>
        drafts.setComposerDraftText(`${target.environmentId}:${target.threadId}`, text),
    }));
    const { appAtomRegistry } = await import("./registry.ts");
    const { userInputDraftsAtom } = await import("./threadRequests.ts");
    const { makeThreadRequestsResolvedAnnouncer, userInputDraftKey } =
      await import("@t3tools/client-runtime/state/thread-requests");
    const first = ThreadId.make("first");
    const id = RuntimeRequestId.make("question");
    const announce = makeThreadRequestsResolvedAnnouncer(ref.environmentId, first);
    announce([{ id, status: "pending" }]);
    appAtomRegistry.set(userInputDraftsAtom, {
      [userInputDraftKey(ref.environmentId, first, id)]: { color: { customAnswer: "Teal" } },
    });
    announce([{ id, status: "expired" }]);
    drafts.setComposerDraftText("second", "Review");
    await vi.runOnlyPendingTimersAsync();
    expect(appAtomRegistry.get(userInputDraftsAtom)).toEqual({});
    expect(JSON.parse(file).drafts).toEqual(original);

    readable = true;
    drafts.setComposerDraftText("second", "Review the logs");
    await vi.runAllTimersAsync();
    expect(JSON.parse(file).drafts).toEqual({
      ...original,
      "env:first": { ...saved, text: `${saved.text}\n\nTeal` },
      second: { text: "Review the logs" },
    });
  } finally {
    vi.doUnmock("../features/thread/Composer.tsx");
    vi.doUnmock("./threads.ts");
    vi.doUnmock("../platform/native.ts");
    vi.doUnmock("../connection/environmentOwnedData.ts");
    vi.useRealTimers();
  }
});
