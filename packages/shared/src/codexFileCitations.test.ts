import { describe, expect, it } from "vite-plus/test";

import { codexFileCitationMarkdown, resolveCodexFileCitationLink } from "./codexFileCitations.ts";
import { renderCodexInlineDirectivesAsMarkdown } from "./codexMarkdownDirectives.ts";
import { sanitizeChatHast } from "./markdownHast.ts";
import { parseMarkdownWithMath } from "./markdownMath.ts";
import {
  extractMarkdownLinkHrefs,
  isMarkdownFileLinkLabel,
  parseMarkdownFileLink,
  resolveMarkdownFileLink,
} from "./markdownLinks.ts";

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

  it("opens forward-slash UNC citations inside the current workspace", () => {
    for (const host of ["files", "localhost"]) {
      const cwd = String.raw`\\${host}\team\repo`;
      const citation = resolveCodexFileCitationLink({
        path: `//${host}/team/repo/src/app.ts`,
        line_range_start: "7",
      });
      expect(citation).not.toBeNull();
      if (!citation) return;
      const copiedHref = extractMarkdownLinkHrefs(codexFileCitationMarkdown(citation))[0];
      for (const href of [citation.href, copiedHref]) {
        expect(resolveMarkdownFileLink(href, cwd)).toMatchObject({
          targetPath: `${cwd}\\src\\app.ts:7`,
          position: { path: `${cwd}\\src\\app.ts`, line: 7 },
        });
      }
    }
  });

  it("keeps UNC citations outside the workspace from becoming file links", () => {
    for (const path of [
      "//other/team/repo/src/app.ts",
      "//files/other/repo/src/app.ts",
      "//localhost/team/repo/src/app.ts",
    ]) {
      const citation = resolveCodexFileCitationLink({ path, line_range_start: "7" });
      expect(resolveMarkdownFileLink(citation?.href, "\\\\files\\team\\repo")).toBeNull();
    }
    expect(resolveCodexFileCitationLink({ path: "///Users/me/repo/src/app.ts" })?.href).toBe(
      "///Users/me/repo/src/app.ts",
    );
  });

  it("rejects missing paths and invalid line numbers", () => {
    expect(resolveCodexFileCitationLink({ purpose: "output" })).toBeNull();
    expect(resolveCodexFileCitationLink({ path: "   " })).toBeNull();
    expect(
      resolveCodexFileCitationLink({ path: "src/main.ts", line_range_start: "not-a-line" }),
    ).toEqual({
      path: "src/main.ts",
      href: "src/main.ts",
      label: "main.ts",
    });
  });

  it.each([
    ["/tmp/draft.md ", "/tmp/draft.md%20", undefined],
    ["/repo/draft.md ", "/repo/draft.md%20", undefined],
    [" draft.md  ", "./%20draft.md%20%20", undefined],
    ["/tmp/draft%20.md  ", "/tmp/draft%2520.md%20%20#L7", "7"],
    ["\u00a0draft.md\n", "./%C2%A0draft.md%0A", undefined],
  ])("preserves boundary spaces in literal filenames: %s", (path, href, line) => {
    const citation = resolveCodexFileCitationLink({ path, line_range_start: line });

    expect(citation?.path).toBe(path);
    expect(citation?.href).toBe(href);
    expect(parseMarkdownFileLink(citation?.href ?? "")).toEqual({
      path: /^\s/.test(path) ? `./${path}` : path,
      ...(line === undefined ? {} : { line: Number(line) }),
    });
    expect(citation && codexFileCitationMarkdown(citation)).toContain(`](<${href}>)`);
    expect(citation && isMarkdownFileLinkLabel(citation.label, citation.href)).toBe(true);
  });

  it.each([
    ["file:///tmp/a%20b.ts", "file:///tmp/a%20b.ts#L7", "/tmp/a b.ts", "a b.ts"],
    ["/tmp/a%20b.ts", "/tmp/a%2520b.ts#L7", "/tmp/a%20b.ts", "a%20b.ts"],
    ["file:///tmp/a%FF#b.ts", "file:///tmp/a%25FF%23b.ts#L7", "/tmp/a%FF#b.ts", "a%FF#b.ts"],
  ])(
    "decodes file URL escapes once but keeps literal percents: %s",
    (path, href, target, label) => {
      const citation = resolveCodexFileCitationLink({ path, line_range_start: "7" });
      expect(citation?.href).toBe(href);
      expect(citation?.label).toBe(label);
      expect(parseMarkdownFileLink(citation?.href ?? "")).toEqual({ path: target, line: 7 });
      expect(citation && isMarkdownFileLinkLabel(citation.label, citation.href)).toBe(true);
    },
  );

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

  it.each([
    [
      "notes:final.txt",
      "7",
      "./notes:final.txt#L7",
      { path: "/workspace/notes:final.txt", line: 7 },
    ],
    ["a:b/c.txt", undefined, "./a:b/c.txt", { path: "/workspace/a:b/c.txt" }],
    ["file:notes.txt", undefined, "./file:notes.txt", { path: "/workspace/file:notes.txt" }],
  ])(
    "disambiguates relative colon-bearing paths: %s (line %s)",
    (path, lineRangeStart, expectedHref, expectedPosition) => {
      const citation = resolveCodexFileCitationLink({
        path,
        ...(lineRangeStart === undefined ? {} : { line_range_start: lineRangeStart }),
      });
      expect(citation?.href).toBe(expectedHref);
      const sanitized = sanitizeChatHast({
        type: "root",
        children: [
          {
            type: "element",
            tagName: "a",
            properties: { href: citation?.href },
            children: [{ type: "text", value: citation?.label ?? "" }],
          },
        ],
      });
      const sanitizedHref =
        sanitized.children[0]?.type === "element"
          ? sanitized.children[0].properties.href
          : undefined;
      expect(sanitizedHref).toBe(expectedHref);
      expect(resolveMarkdownFileLink(String(sanitizedHref), "/workspace")?.position).toEqual(
        expectedPosition,
      );
    },
  );

  it.each([
    "https://example.com/report.pdf",
    "file:/workspace/notes.txt",
    "sandbox:/mnt/data/report.pdf",
    "/workspace/notes:final.txt",
    "C:\\Users\\test\\report.md",
    "C:/Users/test/report.md",
  ])("preserves supported URIs, absolute paths, and Windows drive paths: %s", (path) => {
    expect(resolveCodexFileCitationLink({ path })?.href).toBe(path);
  });
});

describe("codexFileCitationMarkdown", () => {
  it("escapes Markdown syntax in the visible filename", () => {
    const citation = resolveCodexFileCitationLink({
      path: "reports/*draft*_[copy]`~<&|.txt",
    });
    expect(citation && codexFileCitationMarkdown(citation)).toBe(
      "[\\*draft\\*\\_\\[copy\\]\\`\\~\\<\\&\\|.txt](<./reports/*draft*_[copy]`~%3C%26%7C.txt>)",
    );
  });

  it.each([
    [
      ':codex-file-citation{path="/tmp/first&#10;&#10;second.md"}',
      "first\n\nsecond.md",
      "/tmp/first%0A%0Asecond.md",
    ],
    [':codex-file-citation{path="/tmp/^x"}\n\n[^x]: details', "^x", "/tmp/^x"],
  ])("keeps line breaks and carets in filenames inside one link: %s", (source, label, url) => {
    const tree = parseMarkdownWithMath(renderCodexInlineDirectivesAsMarkdown(source));
    const link = tree.children[0]?.type === "paragraph" ? tree.children[0].children[0] : undefined;
    expect(link).toMatchObject({
      type: "link",
      url,
      children: [{ type: "text", value: label }],
    });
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

  it("keeps dollar-delimited filename text literal when math is enabled", () => {
    const citation = resolveCodexFileCitationLink({ path: "/tmp/$x$.txt" });
    const tree = parseMarkdownWithMath(citation ? codexFileCitationMarkdown(citation) : "");
    const link = tree.children[0]?.type === "paragraph" ? tree.children[0].children[0] : undefined;
    expect(link).toMatchObject({
      type: "link",
      url: "/tmp/$x$.txt",
      children: [{ type: "text", value: "$x$.txt" }],
    });
  });
});
