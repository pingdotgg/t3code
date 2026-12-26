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
    const rules = "---\r\n\r\n# A\r\n\r\n---\r\nB";
    expect(maskMarkdownFrontmatter(rules)).toBe(rules);
  });

  it("masks a YAML mapping that starts after a blank line", () => {
    const markdown = "---\n\ntitle: Draft\ntags:\n- a\n\nauthor: Alice\n---\n\nBody";
    expect(maskMarkdownFrontmatter(markdown).trim()).toBe("Body");
  });
});
