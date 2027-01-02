import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
} from "@t3tools/contracts/composerContext";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

const storage = vi.hoisted(() => {
  let uuid = 0;
  let stored: string | undefined;
  let pendingRead: Promise<string | undefined> | undefined;
  const writeWaiters: Array<PromiseWithResolvers<string>> = [];
  return {
    registry: { current: undefined as unknown },
    nextUuid: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
    readDocumentFile: async () => (pendingRead ? pendingRead : stored),
    writeDocumentFile: async (_path: string, contents: string) => {
      stored = contents;
      writeWaiters.shift()?.resolve(contents);
    },
    reset: (raw: string | undefined, gate?: Promise<string | undefined>) => {
      stored = raw;
      pendingRead = gate;
      writeWaiters.length = 0;
    },
    readable: () => {
      pendingRead = undefined;
    },
    nextWrite: () => {
      const waiter = Promise.withResolvers<string>();
      writeWaiters.push(waiter);
      return waiter.promise;
    },
  };
});

vi.mock("../connection/environmentOwnedData.ts", () => ({ clearWhenEnvironmentRemoved: () => {} }));
vi.mock("../platform/native.ts", () => ({
  randomUUID: storage.nextUuid,
  t3Platform: () => ({
    readDocumentFile: storage.readDocumentFile,
    readCacheFile: async () => undefined,
    writeDocumentFile: storage.writeDocumentFile,
  }),
}));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return storage.registry.current;
  },
}));

/** Imports the module as a fresh app launch would, over `raw` as the saved file. */
async function launch(raw?: string, gate?: Promise<string | undefined>) {
  vi.resetModules();
  storage.registry.current = AtomRegistry.make();
  storage.reset(raw, gate);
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
  const { addReviewComment, appAtomRegistry, pendingReviewCommentsAtom } = await launch();
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(comment) };

  expect(addReviewComment(ref, target, comment)).toBe(true);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))[0]?.record).toMatchObject({
    text: comment,
    diff: "@@ -6,0 +7,1 @@\n+const retryLimit = 4;",
  });
});

it("stores oversized file quotes and notes within the draft limits", async () => {
  const { addReviewComment, appAtomRegistry, pendingReviewCommentsAtom } = await launch();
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

  expect(addReviewComment(ref, fileTarget, "")).toBe(true);
  expect(addReviewComment(ref, fileTarget, note)).toBe(true);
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
  } = await launch();
  await waitForReviewCommentsLoaded();
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("snapshot") };

  const emptySnapshot = new Set(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.contextId),
  );
  let write = storage.nextWrite();
  expect(addReviewComment(ref, target, "before send")).toBe(true);
  await write;
  expect(takeReviewComments(ref, "hello", emptySnapshot)).toMatchObject({
    text: "hello",
    context: undefined,
  });

  const capturedIds = new Set(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.contextId),
  );
  write = storage.nextWrite();
  expect(addReviewComment(ref, target, "added during upload")).toBe(true);
  await write;

  write = storage.nextWrite();
  const taken = takeReviewComments(ref, "hello", capturedIds);
  expect(taken.context?.records).toMatchObject([{ text: "before send" }]);
  expect(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.text),
  ).toEqual(["added during upload"]);
  const afterTake = await write;
  expect(afterTake).not.toContain("before send");
  expect(afterTake).toContain("added during upload");

  write = storage.nextWrite();
  taken.restore();
  expect(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.text),
  ).toEqual(["before send", "added during upload"]);
  expect(await write).toContain("before send");
});

it("restores saved comments after restart and merges edits made before load finishes", async () => {
  const firstSession = await launch();
  await firstSession.waitForReviewCommentsLoaded();
  const persistedRef = {
    environmentId: EnvironmentId.make("restart-env"),
    threadId: ThreadId.make("restart-thread"),
  };

  let write = storage.nextWrite();
  expect(firstSession.addReviewComment(persistedRef, target, "Saved before restart")).toBe(true);
  const persistedJson = await write;

  const readGate = Promise.withResolvers<string | undefined>();
  const reloaded = await launch(persistedJson, readGate.promise);

  expect(reloaded.addReviewComment(persistedRef, target, "Added before load")).toBe(true);
  write = storage.nextWrite();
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

it.each(["a failed read", "a record this build cannot read"])(
  "keeps saved comments when one is added after %s",
  async (problem) => {
    const first = await launch();
    const savedRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("saved") };
    let write = storage.nextWrite();
    first.addReviewComment(savedRef, target, "Saved yesterday");
    const document = JSON.parse(await write);
    const future = { kind: "from-a-later-build" };
    let gate: Promise<string | undefined> | undefined;
    if (problem === "a failed read") {
      gate = Promise.reject(new Error("EPERM"));
      gate.catch(() => undefined);
    } else Object.values<unknown[]>(document.comments)[0]!.push(future);
    const raw = JSON.stringify(document);

    const second = await launch(raw, gate);
    if (gate) {
      expect(second.addReviewComment(savedRef, target, "Typed while unreadable")).toBe(true);
      await expect(second.waitForReviewCommentsLoaded()).rejects.toThrow("EPERM");
      // Only the read recovers: had the failed one been saved over, "Saved yesterday" is gone.
      storage.readable();
    }
    write = storage.nextWrite();
    const ref = { ...savedRef, threadId: ThreadId.make("new") };
    expect(second.addReviewComment(ref, target, "Typed today")).toBe(true);
    const after = await write;
    expect(after).toContain("Saved yesterday");
    expect(after).toContain("Typed today");
    expect(after).toContain(gate ? "Typed while unreadable" : future.kind);
  },
);

it("moves pending comments to another thread, updates its draft keys, and saves the move", async () => {
  const {
    addReviewComment,
    appAtomRegistry,
    moveReviewComments,
    pendingReviewCommentsAtom,
    reviewCommentThreadKeysAtom,
    waitForReviewCommentsLoaded,
  } = await launch();
  await waitForReviewCommentsLoaded();
  const from = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("source") };
  const to = { environmentId: EnvironmentId.make("destination"), threadId: ThreadId.make("moved") };

  let write = storage.nextWrite();
  expect(addReviewComment(from, target, "Move with thread")).toBe(true);
  await write;
  expect(appAtomRegistry.get(reviewCommentThreadKeysAtom)).toEqual(["env:source"]);

  write = storage.nextWrite();
  moveReviewComments(from, to);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(from))).toEqual([]);
  expect(
    appAtomRegistry.get(pendingReviewCommentsAtom(to)).map((item) => item.record.text),
  ).toEqual(["Move with thread"]);
  expect(appAtomRegistry.get(reviewCommentThreadKeysAtom)).toEqual(["destination:moved"]);
  const persistedJson = await write;

  const reloaded = await launch(persistedJson);
  await reloaded.waitForReviewCommentsLoaded();
  expect(reloaded.appAtomRegistry.get(reloaded.pendingReviewCommentsAtom(from))).toEqual([]);
  expect(
    reloaded.appAtomRegistry
      .get(reloaded.pendingReviewCommentsAtom(to))
      .map((item) => item.record.text),
  ).toEqual(["Move with thread"]);
});
