import { expect, it } from "vite-plus/test";

import { messagesFor } from "../../i18n/messages.ts";
import { collapsedPlanPreview, planFileName } from "./proposedPlan.ts";

it("falls back to the title as authored, since the preview renders Markdown, as apps/web (#52664)", () => {
  expect(collapsedPlanPreview("# Fix \\*.ts\n", 8, messagesFor("en"))).toBe("Fix \\*.ts");
});

it.each([
  ["# Café Résumé Plan\n", "cafe-resume-plan.md"],
  ["# 修复登录问题\n", "修复登录问题.md"],
  ["# Исправить вход\n", "исправить-вход.md"],
])("plan file names keep the readable title of %j, as apps/web (#53392)", (markdown, filename) => {
  expect(planFileName(markdown)).toBe(filename);
});

it("caps a long plan file name by UTF-8 bytes without splitting a character, as apps/web (#53392)", () => {
  expect(planFileName(`# ${"a".repeat(237)}𠮷b\n`)).toBe(`${"a".repeat(237)}.md`);
});

it.each([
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
])("a collapsed plan preview $name, as apps/web (#56227)", ({ plan, maxLines, preview }) => {
  expect(collapsedPlanPreview(plan.join("\n"), maxLines, messagesFor("en"))).toBe(
    [...preview, "", "..."].join("\n"),
  );
});
