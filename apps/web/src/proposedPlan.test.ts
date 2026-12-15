import { stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCollapsedProposedPlanPreviewMarkdown,
  buildProposedPlanMarkdownFilename,
} from "./proposedPlan";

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

  it("closes a code block the preview cuts through, so the ellipsis stays outside it", () => {
    const plan = [
      "- Step",
      "  ```ts",
      "  const a = 1;",
      "  const b = 2;",
      "  ```",
      "",
      "Done.",
    ].join("\n");
    expect(buildCollapsedProposedPlanPreviewMarkdown(plan, { maxLines: 3 })).toBe(
      ["- Step", "  ```ts", "  const a = 1;", "  ```", "", "..."].join("\n"),
    );
  });

  it.each([
    [["- ```sh", "  npm i", "  ```", "- Next"], "- More"],
    [["10. ```sh", "    npm i", "    ```", "11. Next"], "12. More"],
    [["  ~~~md", "    ~~~sh", "    echo ok", "    ~~~", "  ~~~", "Step 1"], "Step 2"],
  ])("finds where a fenced code block closes: %j", (shown, rest) => {
    expect(
      buildCollapsedProposedPlanPreviewMarkdown([...shown, rest].join("\n"), {
        maxLines: shown.length,
      }),
    ).toBe([...shown, "", "..."].join("\n"));
  });

  it("falls back to the title as authored, since the preview renders Markdown", () => {
    expect(buildCollapsedProposedPlanPreviewMarkdown("# Fix \\*.ts\n")).toBe("Fix \\*.ts");
  });
});

describe("buildProposedPlanMarkdownFilename", () => {
  it.each([
    ["# Café Résumé Plan\n", "cafe-resume-plan.md"],
    ["# 修复登录问题\n", "修复登录问题.md"],
    ["# Исправить вход\n", "исправить-вход.md"],
  ])("keeps the readable title of %j", (markdown, filename) => {
    expect(buildProposedPlanMarkdownFilename(markdown)).toBe(filename);
  });

  it("keeps long English titles whole", () => {
    const title =
      "Improve login security and account recovery with accessible screens and clear validation messages for everyone";
    expect(buildProposedPlanMarkdownFilename(`# ${title}\n`)).toBe(
      `${title.toLowerCase().replaceAll(" ", "-")}.md`,
    );
  });

  it("caps long titles by UTF-8 bytes without splitting a character", () => {
    const filename = buildProposedPlanMarkdownFilename(`# ${"a".repeat(237)}𠮷b\n`);
    expect(filename).toBe(`${"a".repeat(237)}.md`);
  });
});
