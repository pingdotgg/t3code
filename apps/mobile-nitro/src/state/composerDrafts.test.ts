import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { readCacheFile, writeCacheFile, onAppStateChange } = vi.hoisted(() => ({
  readCacheFile: vi.fn(async () =>
    JSON.stringify({
      version: 1,
      drafts: {
        "env:idle~queued-edit~run-1": { text: "Unsaved edit" },
        "env:typing": { text: "Unsent draft" },
        "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
      },
    }),
  ),
  writeCacheFile: vi.fn(async (_path: string, _data: string) => {}),
  onAppStateChange: vi.fn<typeof import("../platform/deviceSignals.ts").onAppStateChange>(
    () => () => {},
  ),
}));
vi.mock("../platform/deviceSignals.ts", () => ({ onAppStateChange }));
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFile,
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
} = await import("./composerDrafts.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("saves the last keystroke when the app goes inactive before the debounce", async () => {
  vi.resetModules();
  const drafts = await import("./composerDrafts.ts");
  readCacheFile.mockRejectedValueOnce(new Error("Cache temporarily unavailable"));
  expect(await drafts.waitForComposerDraftsLoaded()).toBe(false);
  drafts.setComposerDraftText("env:leaving", "Leaving the app");
  const listener = onAppStateChange.mock.calls.at(-1)?.[0];
  await listener?.("inactive");

  expect(JSON.parse(writeCacheFile.mock.calls.at(-1)![1]).drafts).toMatchObject({
    "env:leaving": { text: "Leaving the app" },
    "env:typing": { text: "Unsent draft" },
  });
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
  vi.resetModules();
  const drafts = await import("./composerDrafts.ts");
  expect(await drafts.waitForComposerDraftsLoaded()).toBe(true);

  expect(drafts.readComposerDraft("env:idle").text).toBe("Unsaved edit");
  expect(drafts.readComposerDraft("env:idle~queued-edit~run-1").text).toBe("");
  expect(drafts.readComposerDraft("env:typing").text).toBe("Unsent draft");
  expect(drafts.readComposerDraft("env:typing~queued-edit~run-2").text).toBe("");
});
