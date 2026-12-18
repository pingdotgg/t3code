import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const app = vi.hoisted(() => ({
  files: new Map<string, string>(),
  registry: { current: undefined as unknown },
}));

vi.mock("../platform/native.ts", () => {
  let nextUuid = 0;
  return {
    randomUUID: () => `00000000-0000-4000-8000-${String(++nextUuid).padStart(12, "0")}`,
    t3Platform: () => ({
      readCacheFile: async (name: string) => app.files.get(name),
      writeCacheFile: async (name: string, contents: string) => {
        app.files.set(name, contents);
      },
      removeCacheFiles: async () => {},
    }),
  };
});
vi.mock("../connection/environmentOwnedData.ts", () => ({ clearWhenEnvironmentRemoved: () => {} }));
vi.mock("./registry.ts", () => {
  app.registry.current ??= AtomRegistry.make();
  return { appAtomRegistry: app.registry.current };
});

const { appAtomRegistry } = await import("./registry.ts");
const { addReviewComment, pendingReviewCommentsAtom, takeReviewComments } =
  await import("./reviewComments.ts");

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
])("keeps a note with %s and the quoted diff", (_, comment) => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(comment) };

  expect(addReviewComment(ref, target, comment)).toBe(true);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))[0]?.record).toMatchObject({
    text: comment,
    diff: "@@ -6,0 +7,1 @@\n+const retryLimit = 4;",
  });
});

it("stores oversized file quotes and notes within the draft limits", () => {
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

it("takes only captured review comments and restores them ahead of newer ones", () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("snapshot") };

  const emptySnapshot = new Set(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.contextId),
  );
  expect(addReviewComment(ref, target, "before send")).toBe(true);
  expect(takeReviewComments(ref, "hello", emptySnapshot)).toMatchObject({
    text: "hello",
    context: undefined,
  });

  const capturedIds = new Set(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.contextId),
  );
  expect(addReviewComment(ref, target, "added during upload")).toBe(true);

  const taken = takeReviewComments(ref, "hello", capturedIds);
  expect(taken.context?.records).toMatchObject([{ text: "before send" }]);
  expect(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.text),
  ).toEqual(["added during upload"]);

  taken.restore();
  expect(
    appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record.text),
  ).toEqual(["before send", "added during upload"]);
});

it("keeps unsent review comments and file quotes across an app restart", async () => {
  vi.useFakeTimers();
  try {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("restart") };
    expect(addReviewComment(ref, target, "")).toBe(true);
    expect(addReviewComment(ref, target, "survives restart")).toBe(true);
    await vi.runAllTimersAsync();

    // A relaunch: fresh modules over a fresh atom registry, with only the cache files kept.
    vi.resetModules();
    app.registry.current = undefined;
    const relaunched = await import("./reviewComments.ts");
    const { appAtomRegistry: relaunchedRegistry } = await import("./registry.ts");
    relaunchedRegistry.get(relaunched.pendingReviewCommentsAtom(ref));
    await vi.runAllTimersAsync();

    expect(
      relaunchedRegistry
        .get(relaunched.pendingReviewCommentsAtom(ref))
        .map((comment) => comment.record.text),
    ).toEqual(["", "survives restart"]);
  } finally {
    vi.useRealTimers();
  }
});
