import { describe, expect, it } from "vite-plus/test";

import { maskMarkdownFrontmatter } from "./markdownFrontmatter.ts";

describe("maskMarkdownFrontmatter", () => {
  it("blanks leading frontmatter without moving later offsets", () => {
    const markdown = "---\r\nname: skill\r\n---\r\n# Skill\n- [ ] item\n";
    const masked = maskMarkdownFrontmatter(markdown);

    expect(masked).toBe("   \r\n           \r\n   \r\n# Skill\n- [ ] item\n");
    expect(masked.indexOf("[ ]")).toBe(markdown.indexOf("[ ]"));
  });

  it("leaves unterminated or non-leading fences alone", () => {
    expect(maskMarkdownFrontmatter("---\na: 1\n")).toBe("---\na: 1\n");
    expect(maskMarkdownFrontmatter("# A\n---\nb\n---\n")).toBe("# A\n---\nb\n---\n");
    expect(maskMarkdownFrontmatter("---\na: 1\n----\n")).toBe("---\na: 1\n----\n");
  });

  it.each([
    "---\n\n# Release 2.0\n\nUpgrade the database before you deploy: run `migrate` first.\n\n---\n\n## Changes\n",
    "---\n\n# Release 2.0\n\nNote: upgrade the database before you deploy.\n\n---\n",
    "---\n\nThis release has two parts: a and b.\n\n---\n",
    "\uFEFF---\r\n\r\nSee https://example.com first.\r\n---\r\nBody",
    "---\n\n- step: one\n\n---\n",
  ])("keeps the section under a leading rule and blank line: %j", (markdown) => {
    expect(maskMarkdownFrontmatter(markdown)).toBe(markdown);
  });

  it.each([
    "---\n\ntitle: Draft\n#editorial\nauthor: Alice\n---\n\nBody",
    "---\n\nlast edited: Tuesday\n---\n\nBody",
    '---\n \n# comment\n"quoted key":\n  - a\n...\n\nBody',
    "---\n\n{ name: verify, description: Check }\n---\nBody",
    "---\r\n# editorial comment\r\n---\r\nBody",
    "---\n\n# comment\n---\nBody",
  ])("still hides metadata around blank lines and comments: %j", (markdown) => {
    const masked = maskMarkdownFrontmatter(markdown);
    expect(masked.trim()).toBe("Body");
    expect(masked).toHaveLength(markdown.length);
  });
});
