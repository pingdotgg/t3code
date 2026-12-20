import { stripDisplayedPlanMarkdown } from "@t3tools/shared/proposedPlanText";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCollapsedProposedPlanPreviewMarkdown,
  buildProposedPlanMarkdownFilename,
  resolvePlanFollowUpSubmission,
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

describe("buildProposedPlanMarkdownFilename", () => {
  it.each([
    ["# Café Résumé Plan\n", "cafe-resume-plan.md"],
    ["# 修复登录问题\n", "修复登录问题.md"],
    ["# Исправить вход\n", "исправить-вход.md"],
    ["# Σχέδιο για τον Κόσμος\n", "σχέδιο-για-τον-κόσμος.md"],
  ])("keeps the readable title of %j", (markdown, filename) => {
    expect(buildProposedPlanMarkdownFilename(markdown)).toBe(filename);
  });

  it.each([
    ["# CON\n", "con-plan.md"],
    ["# LPT1\n", "lpt1-plan.md"],
    ["# COM³\n", "com³-plan.md"],
    ["# Console\n", "console.md"],
  ])("avoids Windows device names for %j", (markdown, filename) => {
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

describe("resolvePlanFollowUpSubmission", () => {
  it.each(["", "Consider this "])(
    "keeps context-bearing feedback in plan mode with prose %j",
    (prose) => {
      const draftText = `${prose}[PR #42](t3-context://v1/review-comment/pr-42)`;
      expect(resolvePlanFollowUpSubmission({ draftText, planMarkdown: "# Plan" })).toEqual({
        text: draftText,
        interactionMode: "plan",
      });
    },
  );
  it("switches to default mode when implementing the ready plan without extra text", () => {
    expect(
      resolvePlanFollowUpSubmission({
        draftText: "   ",
        planMarkdown: "## Ship it\n\n- step 1\n",
      }),
    ).toEqual({
      text: "PLEASE IMPLEMENT THIS PLAN:\n## Ship it\n\n- step 1",
      interactionMode: "default",
    });
  });
});
