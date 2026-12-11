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
