import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { appStateListeners, writeCacheFile } = vi.hoisted(() => ({
  appStateListeners: new Set<(state: string) => void>(),
  writeCacheFile: vi.fn(async (_name: string, _contents: string) => {}),
}));

vi.mock("../platform/deviceSignals.ts", () => ({
  onAppStateChange: (listener: (state: string) => void) => {
    appStateListeners.add(listener);
    return () => appStateListeners.delete(listener);
  },
}));
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFile: async () =>
      JSON.stringify({
        version: 1,
        drafts: {
          "env:idle~queued-edit~run-1": { text: "Unsaved edit" },
          "env:typing": { text: "Unsent draft" },
          "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
        },
      }),
    writeCacheFile,
  }),
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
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

  expect(readComposerDraft("env:idle").text).toBe("Unsaved edit");
  expect(readComposerDraft("env:idle~queued-edit~run-1").text).toBe("");
  expect(readComposerDraft("env:typing").text).toBe("Unsent draft");
  expect(readComposerDraft("env:typing~queued-edit~run-2").text).toBe("");
});

it("saves a draft typed just before the app goes to the background", async () => {
  vi.useFakeTimers();
  try {
    await waitForComposerDraftsLoaded();
    writeCacheFile.mockClear();
    setComposerDraftText("env:backgrounded", "Typed right before leaving");

    for (const listener of appStateListeners) listener("background");
    // The save waits only on the already-read file, so a few microtasks drain it.
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();

    expect(writeCacheFile).toHaveBeenCalledTimes(1);

    expect(writeCacheFile.mock.calls[0]![1]).toContain("Typed right before leaving");
  } finally {
    vi.useRealTimers();
  }
});
