import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import {
  ComposerContextRecordsContext,
  ComposerContextReferenceChip,
} from "./composerContextPresentation";

describe("ComposerContextReferenceChip", () => {
  it("keeps the first line's indentation in a multi-line review comment's details", async () => {
    const records = new Map([
      [
        "ctx_r",
        {
          kind: "review-comment" as const,
          record: {
            id: "r",
            sectionId: "file:src/user.ts",
            sectionTitle: "File comment",
            filePath: "src/user.ts",
            startIndex: 0,
            endIndex: 0,
            rangeLabel: "L1",
            text: "  if (!user) return null;\n  return user.name;",
            diff: "",
          },
        },
      ],
    ]);
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <ComposerContextRecordsContext value={records}>
          <ComposerContextReferenceChip
            kind="review-comment"
            contextId="ctx_r"
            label="user.ts L1"
          />
        </ComposerContextRecordsContext>
      </AppAtomRegistryProvider>,
    );
    await page.getByRole("button", { name: /^Review comment,/ }).click();
    await vi.waitFor(() =>
      expect(
        page.getByRole("dialog").element().querySelectorAll("[data-leading-whitespace]"),
      ).toHaveLength(2),
    );
  });
});
