import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000000",
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const { appAtomRegistry } = await import("./registry.ts");
const {
  addReviewComment,
  pendingReviewCommentsAtom,
  relocateReviewComments,
  scopedReviewCommentsAtom,
  takeReviewComments,
} = await import("./reviewComments.ts");
const { queuedRunEditKey, queuedRunEdits } = await import("./queuedRunEdits.ts");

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

it("sends a comment added while editing a queued message with that edit, not the next send", () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("editing") };
  expect(addReviewComment(ref, target, "already pending")).toBe(true);
  appAtomRegistry.set(queuedRunEdits.atom, {
    [queuedRunEditKey(ref)]: {
      runId: RunId.make("run-1"),
      messageId: MessageId.make("message-1"),
      originalText: "queued",
      existingAttachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      followsThreadSelection: true,
    },
  });
  expect(addReviewComment(ref, target, "during edit")).toBe(true);

  const save = takeReviewComments(ref, "queued");
  expect(save.context?.records).toMatchObject([{ text: "during edit" }]);
  expect(save.text.startsWith("queued\n\n")).toBe(true);

  appAtomRegistry.set(queuedRunEdits.atom, {});
  const send = takeReviewComments(ref, "next");
  expect(send.context?.records).toMatchObject([{ text: "already pending" }]);
});

it("shows and moves only an open edit's comments", () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("relocate") };
  expect(addReviewComment(ref, target, "thread note")).toBe(true);
  appAtomRegistry.set(queuedRunEdits.atom, {
    [queuedRunEditKey(ref)]: {
      runId: RunId.make("run-1"),
      messageId: MessageId.make("message-1"),
      originalText: "queued",
      existingAttachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      followsThreadSelection: true,
    },
  });
  expect(addReviewComment(ref, target, "edit note")).toBe(true);
  expect(appAtomRegistry.get(scopedReviewCommentsAtom(ref))).toMatchObject([
    { record: { text: "edit note" } },
  ]);

  const unchanged = { ...target.lines[0]!, content: "const other = 1;" };
  relocateReviewComments(ref, target.sectionId, [
    { path: target.filePath, lines: [unchanged, target.lines[0]!] },
  ]);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))).toMatchObject([
    { record: { text: "thread note", startIndex: 0 } },
    { record: { text: "edit note", startIndex: 1 } },
  ]);
  appAtomRegistry.set(queuedRunEdits.atom, {});
});
