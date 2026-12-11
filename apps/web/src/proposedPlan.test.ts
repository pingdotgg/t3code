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

  it("caps long titles without leaving half a surrogate pair", () => {
    const filename = buildProposedPlanMarkdownFilename(`# ${"a".repeat(79)}𠀀 rest\n`);
    expect(filename).toBe(`${"a".repeat(79)}.md`);
  });
});
