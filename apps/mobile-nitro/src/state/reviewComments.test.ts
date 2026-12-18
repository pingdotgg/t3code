import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const {
  readCacheFile,
  writeCacheFile,
  environmentClears,
  nextUuid,
  registry,
  resetStorage,
  failNextWrite,
  waitForNextWrite,
} = vi.hoisted(() => {
  let uuidCounter = 0;
  let stored: string | undefined;
  let pendingRead: PromiseWithResolvers<string | undefined> | undefined;
  let nextWriteFailure: Error | undefined;
  const writeWaiters: Array<PromiseWithResolvers<string>> = [];
  const environmentClears: Array<(environmentId: string) => Promise<void> | void> = [];
  const registry = { current: undefined as unknown };
  const readCacheFile = vi.fn(async (_path: string) =>
    pendingRead ? pendingRead.promise : stored,
  );
  const writeCacheFile = vi.fn(async (_path: string, contents: string) => {
    const failure = nextWriteFailure;
    nextWriteFailure = undefined;
    if (failure) throw failure;
    stored = contents;
    writeWaiters.shift()?.resolve(contents);
  });
  return {
    readCacheFile,
    writeCacheFile,
    environmentClears,
    registry,
    nextUuid: () => {
      uuidCounter += 1;
      return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, "0")}`;
    },
    resetStorage: (raw: string | undefined, gate?: PromiseWithResolvers<string | undefined>) => {
      stored = raw;
      pendingRead = gate;
      nextWriteFailure = undefined;
      writeWaiters.length = 0;
    },
    failNextWrite: (error: Error) => {
      nextWriteFailure = error;
    },
    waitForNextWrite: () => {
      const waiter = Promise.withResolvers<string>();
      writeWaiters.push(waiter);
      return waiter.promise;
    },
  };
});

vi.mock("../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: (clear: (environmentId: string) => Promise<void> | void) =>
    environmentClears.push(clear),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: nextUuid,
  t3Platform: () => ({ readCacheFile, writeCacheFile }),
}));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return registry.current;
  },
}));

async function loadFreshModule(raw?: string, gate?: PromiseWithResolvers<string | undefined>) {
  vi.resetModules();
  environmentClears.length = 0;
  registry.current = AtomRegistry.make();
  resetStorage(raw, gate);
  const [mod, { appAtomRegistry }] = await Promise.all([
    import("./reviewComments.ts"),
    import("./registry.ts"),
  ]);
  return { ...mod, appAtomRegistry };
}

const target: ReviewCommentTarget = {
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
      content: "const retryLimit = 4;",
    },
  ],
};

it.each([
  ["a closing tag", "Keep </review_comment> literal"],
  ["an unclosed three-backtick fence", "Try\n```ts\nconst a = 1;"],
])("keeps a note with %s and the quoted diff", async (_, comment) => {
  const { addReviewComment, appAtomRegistry, pendingReviewCommentsAtom } = await loadFreshModule();
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(comment) };

  const write = waitForNextWrite();
  expect(addReviewComment(ref, target, comment)).toBe(true);
  await write;
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))[0]?.record).toMatchObject({
    text: comment,
    diff: "@@ -6,0 +7,1 @@\n+const retryLimit = 4;",
  });
});

it("stores oversized file quotes and notes within the draft limits", async () => {
  const { addReviewComment, appAtomRegistry, pendingReviewCommentsAtom } = await loadFreshModule();
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("file-quote") };
  const filePath = `${"nested/".repeat(45)}large.ts`;
  const lines = ["const first = 1;", "x".repeat(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS + 1)];
  const fileTarget: ReviewCommentTarget = {
    sectionId: `file:${filePath}`,
    sectionTitle: "File comment",
    filePath,
    startIndex: 0,
    endIndex: 1,
    lines: lines.map((content, index) => ({
      change: "context",
      oldLineNumber: index + 1,
      newLineNumber: index + 1,
      oldPosition: index + 1,
      newPosition: index + 1,
      content,
    })),
  };
  const note = "n".repeat(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS + 1);

  const firstWrite = waitForNextWrite();
  const secondWrite = waitForNextWrite();
  expect(addReviewComment(ref, fileTarget, "")).toBe(true);
  expect(addReviewComment(ref, fileTarget, note)).toBe(true);
  await Promise.all([firstWrite, secondWrite]);
  const records = appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record);
  expect(records).toMatchObject([
    { sectionTitle: "File excerpt", text: "" },
    { sectionTitle: "File comment", text: expect.stringMatching(/… truncated …$/) },
  ]);
  expect(records[0]!.sectionId).toBe(fileTarget.sectionId.slice(0, 255));
  expect(records[0]!.filePath).toBe(filePath);
  expect(records[0]!.diff).toHaveLength(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS);
  expect(records[0]!.diff).toMatch(/^const first = 1;\nx+\n… truncated …$/);
  expect(records[1]!.diff).toBe(records[0]!.diff);
  expect(records[1]!.text).toHaveLength(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS);
});

it("takes only captured review comments and restores them ahead of newer ones", async () => {
  const {
    addReviewComment,
    appAtomRegistry,
    pendingReviewCommentsAtom,
    takeReviewComments,
    waitForReviewCommentsLoaded,
  } = await loadFreshModule();
  await waitForReviewCommentsLoaded();
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("snapshot") };

  const emptySnapshot = new Set(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.contextId),
  );
  let write = waitForNextWrite();
  expect(addReviewComment(ref, target, "before send")).toBe(true);
  await write;
  expect(takeReviewComments(ref, "hello", emptySnapshot)).toMatchObject({
    text: "hello",
    context: undefined,
  });

  const capturedIds = new Set(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.contextId),
  );
  write = waitForNextWrite();
  expect(addReviewComment(ref, target, "added during upload")).toBe(true);
  await write;

  write = waitForNextWrite();
  const taken = takeReviewComments(ref, "hello", capturedIds);
  expect(taken.context?.records).toMatchObject([{ text: "before send" }]);
  expect(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.text),
  ).toEqual(["added during upload"]);
  const afterTake = await write;
  expect(afterTake).not.toContain("before send");
  expect(afterTake).toContain("added during upload");

  write = waitForNextWrite();
  taken.restore();
  expect(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.text),
  ).toEqual(["before send", "added during upload"]);
  const afterRestore = await write;
  expect(afterRestore).toContain("before send");
  expect(afterRestore).toContain("added during upload");
});

it("persists take/restore and draft discard, recovers from a failed write, and clears only the removed environment", async () => {
  const {
    addReviewComment,
    appAtomRegistry,
    clearReviewComments,
    pendingReviewCommentsAtom,
    takeReviewComments,
    waitForReviewCommentsLoaded,
  } = await loadFreshModule();
  await waitForReviewCommentsLoaded();

  const keptRef = { environmentId: EnvironmentId.make("keep"), threadId: ThreadId.make("t1") };
  const prefixedRef = {
    environmentId: EnvironmentId.make("removed-other"),
    threadId: ThreadId.make("t2"),
  };
  const removedRef = {
    environmentId: EnvironmentId.make("removed"),
    threadId: ThreadId.make("t3"),
  };
  const discardedRef = {
    environmentId: EnvironmentId.make("keep"),
    threadId: ThreadId.make("discarded"),
  };

  failNextWrite(new Error("disk busy"));
  let write = waitForNextWrite();
  expect(addReviewComment(keptRef, target, "Check retry limit")).toBe(true);
  expect(addReviewComment(prefixedRef, target, "Keep prefixed env")).toBe(true);
  const afterRecovery = await write;
  expect(afterRecovery).toContain("Check retry limit");
  expect(afterRecovery).toContain("Keep prefixed env");

  write = waitForNextWrite();
  expect(addReviewComment(removedRef, target, "Drop with env")).toBe(true);
  expect(await write).toContain("Drop with env");

  write = waitForNextWrite();
  expect(addReviewComment(discardedRef, target, "Drop with draft")).toBe(true);
  expect(await write).toContain("Drop with draft");

  write = waitForNextWrite();
  clearReviewComments(discardedRef);
  expect(await write).not.toContain("Drop with draft");

  write = waitForNextWrite();
  const taken = takeReviewComments(keptRef, "Please fix");
  expect(taken.context?.records).toHaveLength(1);
  expect(await write).not.toContain("Check retry limit");

  write = waitForNextWrite();
  taken.restore();
  expect(await write).toContain("Check retry limit");

  write = waitForNextWrite();
  for (const clear of environmentClears) await clear("removed");
  const afterRemoval = await write;
  expect(afterRemoval).not.toContain("Drop with env");
  expect(afterRemoval).toContain("Check retry limit");
  expect(afterRemoval).toContain("Keep prefixed env");
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(removedRef))).toEqual([]);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(prefixedRef))).toHaveLength(1);
});

it("restores saved comments after restart and merges edits made before load finishes", async () => {
  const firstSession = await loadFreshModule();
  await firstSession.waitForReviewCommentsLoaded();
  const persistedRef = {
    environmentId: EnvironmentId.make("restart-env"),
    threadId: ThreadId.make("restart-thread"),
  };

  let write = waitForNextWrite();
  expect(firstSession.addReviewComment(persistedRef, target, "Saved before restart")).toBe(true);
  const persistedJson = await write;

  const readGate = Promise.withResolvers<string | undefined>();
  const reloaded = await loadFreshModule(persistedJson, readGate);

  expect(reloaded.addReviewComment(persistedRef, target, "Added before load")).toBe(true);
  write = waitForNextWrite();
  readGate.resolve(persistedJson);
  await reloaded.waitForReviewCommentsLoaded();

  const comments = reloaded.appAtomRegistry.get(reloaded.pendingReviewCommentsAtom(persistedRef));
  expect(comments.map((item) => item.record.text)).toEqual([
    "Saved before restart",
    "Added before load",
  ]);
  const mergedJson = await write;
  expect(mergedJson).toContain("Saved before restart");
  expect(mergedJson).toContain("Added before load");
});
