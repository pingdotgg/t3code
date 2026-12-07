import "~/index.css";

import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { reviewCommentContextId } from "~/lib/composerContextRecords";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { render } from "../../test/render";

// The pool starts its workers before showing any code, which can outlast a cold CI browser.
vi.mock(import("~/components/DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

import {
  ComposerContextRecordsContext,
  ComposerContextReferenceChip,
  composerContextRecordsFromDraft,
} from "./composerContextPresentation";

it("highlights a file comment's quoted code in the file's language, not as a diff", async () => {
  await getSyntaxHighlighterPromise("typescript");
  const comment = buildFileReviewComment({
    id: "comment-file",
    filePath: "src/server.ts",
    startLine: 1,
    endLine: 1,
    text: "Check this",
    contents: "export const answer = 42;\n",
  });
  // The details open in a popover portalled outside the rendered container.
  await using _screen = await render(
    <ComposerContextRecordsContext
      value={composerContextRecordsFromDraft({ terminalContexts: [], reviewComments: [comment] })}
    >
      <ComposerContextReferenceChip
        kind="review-comment"
        contextId={reviewCommentContextId(comment.id)}
        label="server.ts L1"
      />
    </ComposerContextRecordsContext>,
    { router: false },
  );

  await page.getByRole("button", { name: /Show details/ }).click();
  const line = () =>
    document.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-line]") ?? null;
  await vi.waitFor(() => expect(line()?.textContent).toContain("answer"));
  // TypeScript colours the keyword apart from the name; a diff grammar leaves the line one colour.
  await vi.waitFor(() => {
    const colours = new Set(
      Array.from(line()!.querySelectorAll("span"), (span) => getComputedStyle(span).color),
    );
    expect(colours.size).toBeGreaterThan(1);
  });
});
