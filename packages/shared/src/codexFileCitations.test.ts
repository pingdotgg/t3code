import { describe, expect, it } from "vite-plus/test";

import { codexFileCitationMarkdown, resolveCodexFileCitationLink } from "./codexFileCitations.ts";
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
    "https://example.com/my%20docs/report.pdf?download=1&page=2#summary",
    "file:/workspace/notes.txt",
    "sandbox:/mnt/data/report.pdf",
    "/workspace/notes:final.txt",
    "C:\\Users\\test\\report.md",
    "C:/Users/test/report.md",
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

  it("escapes Markdown syntax in the visible filename", () => {
    const citation = resolveCodexFileCitationLink({
      path: "reports/*draft*_[copy]`~<&|.txt",
    });
    expect(citation && codexFileCitationMarkdown(citation)).toBe(
      "[\\*draft\\*\\_\\[copy\\]\\`\\~\\<\\&\\|.txt](<./reports/*draft*_[copy]`~%3C%26%7C.txt>)",
    );
  });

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
