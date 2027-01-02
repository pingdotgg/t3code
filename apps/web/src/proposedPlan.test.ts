import { stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { describe, expect, it } from "vite-plus/test";

import { buildCollapsedProposedPlanPreviewMarkdown } from "./proposedPlan";

describe("buildCollapsedProposedPlanPreviewMarkdown", () => {
  it.each(["node smoke-check.mjs"])(
    "keeps an exact-fit preview with %s in the code example",
    (example) => {
      const body = Array.from({ length: 7 }, (_, index) => `Step ${index + 1}`).join("\n");
      const plan = ["```sh", example, "```", "", "# Release plan", "", body].join("\n");
      const displayed = stripDisplayedPlanMarkdown(plan);
      expect(buildCollapsedProposedPlanPreviewMarkdown(plan, { maxLines: 10 })).toBe(displayed);
      expect(
        buildCollapsedProposedPlanPreviewMarkdown(`${plan}\nAnother step`, { maxLines: 10 }),
      ).toBe(`${displayed}\n\n...`);
    },
  );

  it.each([
    {
      name: "closes an indented code block it cuts through",
      plan: ["- Step", "  ```ts", "  const a = 1;", "  const b = 2;", "  ```", "", "Done."],
      maxLines: 3,
      preview: ["- Step", "  ```ts", "  const a = 1;", "  ```"],
    },
    {
      name: "closes a code block opened on a list marker line at the item's indent",
      plan: ["10. ```sh", "    npm i", "    npm test", "    ```", "11. Next"],
      maxLines: 2,
      preview: ["10. ```sh", "    npm i", "    ```"],
    },
    {
      name: "adds no fence after a closed code block opened on a list marker line",
      plan: ["- ```sh", "  npm i", "  ```", "- Next", "- More"],
      maxLines: 4,
      preview: ["- ```sh", "  npm i", "  ```", "- Next"],
    },
    {
      name: "adds no fence after an unclosed code block that ended with its list item",
      plan: ["- ~~~sh", "  npm i", "- Next", "", "Step 1", "Step 2"],
      maxLines: 4,
      preview: ["- ~~~sh", "  npm i", "- Next", "", "Step 1"],
    },
  ])("$name, so the ellipsis stays outside it", ({ plan, maxLines, preview }) => {
    expect(buildCollapsedProposedPlanPreviewMarkdown(plan.join("\n"), { maxLines })).toBe(
      [...preview, "", "..."].join("\n"),
    );
  });

  it("falls back to the title as authored, since the preview renders Markdown", () => {
    expect(buildCollapsedProposedPlanPreviewMarkdown("# Fix \\*.ts\n")).toBe("Fix \\*.ts");
  });
});
