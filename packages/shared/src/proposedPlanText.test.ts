import { expect, it } from "vite-plus/test";
import {
  proposedPlanFileName,
  proposedPlanTitle,
  stripDisplayedPlanMarkdown,
} from "./proposedPlanText.ts";

it.each([
  ["# Café Résumé Plan\n", "cafe-resume-plan.md"],
  ["# 修复登录问题\n", "修复登录问题.md"],
  ["# Исправить вход\n", "исправить-вход.md"],
  ["# Σχέδιο για τον Κόσμος\n", "σχέδιο-για-τον-κόσμος.md"],
  ["# Don’t break ‘quoted’ words\n", "dont-break-quoted-words.md"],
])("plan file names keep the readable title of %j", (markdown, filename) => {
  expect(proposedPlanFileName(markdown)).toBe(filename);
});

it.each([
  ["# CON\n", "con-plan.md"],
  ["# LPT1\n", "lpt1-plan.md"],
  ["# COM³\n", "com³-plan.md"],
  ["# Console\n", "console.md"],
])("plan file names avoid Windows device names for %j", (markdown, filename) => {
  expect(proposedPlanFileName(markdown)).toBe(filename);
});

it("plan file names keep long English titles whole", () => {
  const title =
    "Improve login security and account recovery with accessible screens and clear validation messages for everyone";
  expect(proposedPlanFileName(`# ${title}\n`)).toBe(
    `${title.toLowerCase().replaceAll(" ", "-")}.md`,
  );
});

it("plan file names cap long titles by UTF-8 bytes without splitting a character", () => {
  expect(proposedPlanFileName(`# ${"a".repeat(237)}𠮷b\n`)).toBe(`${"a".repeat(237)}.md`);
});

it("takes the plan title from headings outside code", () => {
  for (const [open, inner, close] of [
    ["```bash", "~~~", "```"],
    ["~~~bash", "```", "~~~"],
    ["````bash", "```", "````"],
    ["```html", "<!--", "```"],
    ["```md", "```\u00a0", "``` \t"],
    ["```md\u2028", "example", "```"],
  ]) {
    const code = `${open}\n# Back up database\n${inner}\n# Still code\n${close}\n`;
    expect(proposedPlanTitle(`${code}\n## Real Plan Title\n`)).toBe("Real Plan Title");
  }
  expect(proposedPlanTitle("```bash\n# Back up database\n")).toBeNull();
  expect(proposedPlanTitle("\t# Back up database\n\n## Real Plan Title")).toBe("Real Plan Title");
});

it("strips the displayed plan title and summary after leading blank lines", () => {
  const markdown = "\r\n# My Plan\r\n\r\n## Summary\r\n\r\nBody text";
  expect(proposedPlanTitle(markdown)).toBe("My Plan");
  expect(stripDisplayedPlanMarkdown(markdown)).toBe("Body text");
  expect(stripDisplayedPlanMarkdown("\n# Plan\n\nSummary\n---\n\nBody")).toBe("Body");
  expect(proposedPlanTitle("# [web][&amp;] Fix\n\nBody")).toBe("[web][&] Fix");
  const bracketedRef = "# [web][&amp;] Fix\n\n[&amp;]: https://example.com";
  expect(proposedPlanTitle(bracketedRef)).toBe("[web][&amp;] Fix");
  expect(stripDisplayedPlanMarkdown(bracketedRef)).toBe("[&amp;]: https://example.com");
});

it("decodes Markdown escapes and character references in the title", () => {
  expect(proposedPlanTitle("# Fix \\*.ts &amp; `a\\*b` in **R&amp;D**")).toBe(
    "Fix *.ts & `a\\*b` in **R&D**",
  );
  expect(proposedPlanTitle("# &#32;")).toBeNull();
});

it("strips every complete HTML comment on a leading line before the title", () => {
  for (const [plan, displayed] of [
    ["<!-- a --> <!-- b -->\n# Title\nBody", "Body"],
    ["<!-- a\nb --><!-- c -->\n# Title\nBody", "Body"],
    ["<!-- a --> <!-- b --> note\n# Title\nBody", "<!-- a --> <!-- b --> note\n\nBody"],
    ["<!-- a --> <!-- b\n# Title\nBody\nA-->B", "<!-- a --> <!-- b\n\nBody\nA-->B"],
  ] as const) {
    expect(stripDisplayedPlanMarkdown(plan)).toBe(displayed);
  }
});
