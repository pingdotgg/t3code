import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { render } from "../../test/render";
import {
  ComposerContextRecordsContext,
  ComposerContextReferenceChip,
  type ComposerDraftContextRecords,
} from "./composerContextPresentation";

describe("ComposerContextReferenceChip", () => {
  it("keeps the tags and line breaks of a review comment as text", async () => {
    const record: ReviewCommentContext = {
      id: "rc-1",
      sectionId: "working-tree",
      sectionTitle: "Working tree",
      filePath: "src/App.tsx",
      startIndex: 2,
      endIndex: 2,
      rangeLabel: "Line 3",
      text: "Wrap this in <Suspense> instead\nand drop the <div> wrapper",
      diff: "",
    };
    const records: ComposerDraftContextRecords = new Map([
      ["review-comment_rc-1", { kind: "review-comment", record }],
    ]);
    await using screen = await render(
      <ComposerContextRecordsContext value={records}>
        <ComposerContextReferenceChip
          kind="review-comment"
          contextId="review-comment_rc-1"
          label="App.tsx"
        />
      </ComposerContextRecordsContext>,
    );

    await screen.getByRole("button", { name: /App\.tsx/ }).click();
    const comment = () =>
      [...document.body.querySelectorAll("p")].find((paragraph) =>
        paragraph.textContent?.includes("Wrap this in"),
      );
    await expect.poll(() => comment()).toBeDefined();
    expect(comment()!.textContent).toBe(
      "Wrap this in <Suspense> instead\nand drop the <div> wrapper",
    );
    expect(comment()!.querySelector("br")).not.toBeNull();
    expect(comment()!.querySelector("div")).toBeNull();
  });
});
