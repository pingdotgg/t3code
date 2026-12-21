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
      href: "reports/100%25 %231%3F draft.md#L7",
      label: "100% #1? draft.md",
      lineRangeStart: 7,
    });
  });

  it.each([
    "https://example.com/report.pdf",
    "https://example.com/my%20docs/report.pdf?download=1&page=2#summary",
    "C:\\Users\\test\\report.md",
    "sandbox:C:/Users/test/report.md",
  ])("preserves supported URIs, absolute paths, and Windows drive paths: %s", (path) => {
    expect(resolveCodexFileCitationLink({ path })?.href).toBe(path);
  });

  it("keeps a web URL's own fragment instead of adding a second one", () => {
    expect(
      resolveCodexFileCitationLink({
        path: "https://example.com/main.ts#L10",
        line_range_start: "20",
      })?.href,
    ).toBe("https://example.com/main.ts#L10");
  });

  it.each(["sandbox:%2Ftmp%2Freport.md", "sandbox:%2ftmp%2freport.md"])(
    "preserves encoded POSIX sandbox citations and resolves their target: %s",
    (path) => {
      const citation = resolveCodexFileCitationLink({ path, line_range_start: "7" });
      expect(citation).toEqual({
        path,
        href: `${path}#L7`,
        label: "report.md",
        lineRangeStart: 7,
      });
      expect(resolveMarkdownFileLink(citation?.href, "/workspace")).toMatchObject({
        targetPath: "/tmp/report.md:7",
        position: { path: "/tmp/report.md", line: 7 },
      });
    },
  );

  it.each([
    ["sandbox:%5Ctmp%5Creport.md", "./sandbox:%255Ctmp%255Creport.md"],
    [
      "sandbox:%2F%2Fserver%2Fshare%2Fnotes.txt",
      "./sandbox:%252F%252Fserver%252Fshare%252Fnotes.txt",
    ],
  ])("keeps rejected encoded sandbox citations escaped as relative paths: %s", (path, href) => {
    expect(resolveCodexFileCitationLink({ path })?.href).toBe(href);
  });
});

describe("codexFileCitationMarkdown", () => {
  it.each([
    [
      "https://example.com/report.pdf?download=1&page=2",
      "https://example.com/report.pdf?download=1&page=2#L7",
    ],
    ["https://example.com/?a=1&copy;", "https://example.com/?a=1%26copy;#L7"],
  ])("keeps web URL query separators when copied: %s", (path, url) => {
    const citation = resolveCodexFileCitationLink({ path, line_range_start: "7" });
    const tree = parseMarkdownWithMath(citation ? codexFileCitationMarkdown(citation) : "");
    const link = tree.children[0]?.type === "paragraph" ? tree.children[0].children[0] : undefined;
    expect(link?.type === "link" ? link.url : undefined).toBe(url);
  });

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
