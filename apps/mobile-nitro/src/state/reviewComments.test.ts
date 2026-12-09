import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => {
  let id = 0;
  return { randomUUID: () => `id-${++id}` };
});
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const { appAtomRegistry } = await import("./registry.ts");
const { addReviewComment, pendingReviewCommentsAtom } = await import("./reviewComments.ts");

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
  ["an unclosed four-backtick fence", "Try\n````ts\nconst a = 1;"],
  ["an unclosed three-backtick fence", "Try\n```ts\nconst a = 1;"],
])("keeps a note with %s and the quoted diff", (_, comment) => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(comment) };

  expect(addReviewComment(ref, target, comment)).toBe(true);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))[0]?.record).toMatchObject({
    text: comment,
    diff: "@@ -6,0 +7,1 @@\n+const retryLimit = 4;",
  });
});
