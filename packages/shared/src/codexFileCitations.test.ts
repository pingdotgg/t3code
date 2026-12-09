import { describe, expect, it } from "vite-plus/test";

import { codexFileCitationMarkdown, resolveCodexFileCitationLink } from "./codexFileCitations.ts";
import { renderCodexInlineDirectivesAsMarkdown } from "./codexMarkdownDirectives.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import { resolveMarkdownFileLink } from "./markdownLinks.ts";

describe("resolveCodexFileCitationLink", () => {
  it("resolves the attributes emitted by Codex", () => {
    expect(
      resolveCodexFileCitationLink({
        path: "/workspace/outputs/issue-2387-sparse-diagonal.xlsx",
        purpose: "output",
      }),
    ).toEqual({
      path: "/workspace/outputs/issue-2387-sparse-diagonal.xlsx",
      href: "/workspace/outputs/issue-2387-sparse-diagonal.xlsx",
      label: "issue-2387-sparse-diagonal.xlsx",
    });
  });

  it("carries the first cited line into the file href", () => {
    expect(
      resolveCodexFileCitationLink({
        path: "src/main.ts",
        line_range_start: "42",
        line_range_end: "48",
        git_url: "https://example.com/main.ts",
      }),
    ).toEqual({
      path: "src/main.ts",
      href: "src/main.ts#L42",
      label: "main.ts",
      lineRangeStart: 42,
    });
  });

  it("preserves URL syntax characters in file paths", () => {
    expect(
      resolveCodexFileCitationLink({
        path: "reports/100% #1? draft.md",
        line_range_start: "7",
      }),
    ).toEqual({
      path: "reports/100% #1? draft.md",
      href: "./reports/100%25 %231%3F draft.md#L7",
      label: "100% #1? draft.md",
      lineRangeStart: 7,
    });
  });

  it.each(["https://example.com/report.pdf", "C:\\Users\\test\\report.md"])(
    "preserves supported URIs, absolute paths, and Windows drive paths: %s",
    (path) => {
      expect(resolveCodexFileCitationLink({ path })?.href).toBe(path);
    },
  );
});

describe("codexFileCitationMarkdown", () => {
  it.each(["/project/config", "file:///project/config", "/project/a b#1"])(
    "opens extensionless absolute citations outside known roots: %s",
    (path) => {
      const source = `:codex-file-citation{path="${path}" line_range_start="7"}`;
      const citation = resolveCodexFileCitationLink({ path, line_range_start: "7" });
      const filePath = path.replace(/^file:\/\//, "");
      for (const markdown of [
        renderCodexInlineDirectivesAsMarkdown(source),
        citation ? codexFileCitationMarkdown(citation) : "",
      ]) {
        const tree = parseMarkdownWithMath(markdown);
        const link =
          tree.children[0]?.type === "paragraph" ? tree.children[0].children[0] : undefined;
        const url = link?.type === "link" ? link.url : undefined;
        expect(resolveMarkdownFileLink(url, "/project")).toMatchObject({
          targetPath: `${filePath}:7`,
          position: { path: filePath, line: 7 },
        });
      }
    },
  );
});
