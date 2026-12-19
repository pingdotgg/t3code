import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { writeCacheFile, removeCacheFiles, environmentClears, hooks } = vi.hoisted(() => ({
  removeCacheFiles: vi.fn(async (_path: string) => {}),
  writeCacheFile: vi.fn(async (_name: string, _contents: string) => {}),
  environmentClears: [] as Array<(environmentId: string) => Promise<void> | void>,
  hooks: {
    effect: undefined as (() => void | (() => void)) | undefined,
    appState: undefined as ((phase: string) => void) | undefined,
  },
}));

vi.mock("react", () => ({
  useEffect: (effect: () => void | (() => void)) => {
    hooks.effect = effect;
  },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ drafts: {}, ready: false, error: null }),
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
    setAppStateListener: (listener: ((phase: string) => void) | undefined) => {
      hooks.appState = listener;
    },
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

it("flushes pending PR review drafts on background and unmount", async () => {
  const { usePullRequestReviewDraft } = await import("./pullRequestReviewDrafts.ts");
  const store = usePullRequestReviewDraft({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    repository: "t3/code",
    number: 42,
  });
  const cleanup = hooks.effect?.();
  await store.flush();

  store.update((draft) => ({ ...draft, summary: "Backgrounded" }));
  hooks.appState?.("background");
  await Promise.resolve();
  expect(writeCacheFile).toHaveBeenLastCalledWith(
    "pull-request-drafts.json",
    expect.stringContaining("Backgrounded"),
  );
  await store.flush();

  store.update((draft) => ({ ...draft, summary: "Unmounted" }));
  cleanup?.();
  expect(hooks.appState).toBeUndefined();
  await Promise.resolve();
  expect(writeCacheFile).toHaveBeenLastCalledWith(
    "pull-request-drafts.json",
    expect.stringContaining("Unmounted"),
  );
});
