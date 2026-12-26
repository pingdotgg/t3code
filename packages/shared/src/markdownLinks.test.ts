import { describe, expect, it } from "vite-plus/test";
import { serializeComposerFileLink } from "./composerTrigger.ts";
import {
  markdownWithFileLinkLabelPositions,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  resolveMarkdownFileLinkTarget,
} from "./markdownLinks.ts";

import {
  INLINE_CODE_FILE_LINK_REGEX,
  absoluteFilePathMatches,
  inlineCodeFilePathCandidate,
  isInlineCodeFileLink,
  isMarkdownFileLinkLabel,
  parseMarkdownFileLink,
  resolveMarkdownFileLinkPosition,
} from "./markdownLinks.ts";

describe("isMarkdownFileLinkLabel", () => {
  // regression: #15509 descriptive labels are not mistaken for the linked file name
  it.each([
    ["validates the input", "/repo/src/example.ts:12", false],
    ["example.ts:12", "/repo/src/example.ts:12", true],
    ["example.ts:12", "/repo/src/example.ts", true],
    ["example.ts", "/repo/src/example.ts:12", true],
    ["example.ts:13", "/repo/src/example.ts:12", false],
  ])("classifies %s for %s", (label, href, expected) => {
    expect(isMarkdownFileLinkLabel(label, href)).toBe(expected);
  });
});

describe("resolveMarkdownFileLinkPosition", () => {
  it("uses matching label details while keeping explicit destination positions", () => {
    expect(
      resolveMarkdownFileLinkPosition("/repo/src/C%23/Program.cs", "src/C#/Program.cs:141"),
    ).toEqual({ path: "/repo/src/C#/Program.cs", line: 141 });
    expect(resolveMarkdownFileLinkPosition("/repo/example.ts:12", "example.ts:12:5")).toEqual({
      path: "/repo/example.ts",
      line: 12,
      column: 5,
    });
    expect(resolveMarkdownFileLinkPosition("/repo/example.ts:12", "example.ts:12-15")).toEqual({
      path: "/repo/example.ts",
      line: 12,
      endLine: 15,
    });
    expect(resolveMarkdownFileLinkPosition("/repo/example.ts:12:3", "example.ts:12:5")).toEqual({
      path: "/repo/example.ts",
      line: 12,
      column: 3,
    });
  });
});

describe("inlineCodeFilePathCandidate", () => {
  // regression: #13909 model ids in inline code do not become file chips
  it.each([
    ["src\\main.ts", "src/main.ts"],
    ["allocator.cc:217", "allocator.cc:217"],
    ["src/http.ts:42-64", "src/http.ts:42-64"],
    ["origin/main", null],
    ["z-ai/glm-5.3", null],
    ["docker/Dockerfile", "docker/Dockerfile"],
    ["api/Pipfile", "api/Pipfile"],
    // punctuation that names a file in a link destination is syntax in code
    ["!dist/index.js", null],
    ["src/a.ts,src/b.ts", null],
    ["make&&./run.sh", null],
    ["docs/R&D/notes.md", null],
    ["odd/C%23.md", null],
    // regression: #30757 an agent's shortened path is not a file
    ["/tmp/claude-1000/...", null],
    // regression: #47935 a bare root is not a folder chip
    ["~/", null],
    ["./", null],
    ["../", null],
    ["/", null],
    // regression: #37740 absolute paths with spaces are files, commands are not
    ["/Users/me/Path Test/notes with spaces.md", "/Users/me/Path Test/notes with spaces.md"],
    ["cd /tmp && ls", null],
    ["~\\@work\\notes.md", "~/@work/notes.md"],
    ["~\\$235/mo", null],
    ["\\$0.50", null],
    // resolvers cut a name at `#` or `?`, so such a path would open a cut-off file
    ["~/src/C#/Program.cs", null],
    ["/Users/me/What?.md", null],
    ["/home/u/a.ts#L12", "/home/u/a.ts#L12"],
    ["src/a.ts#L12C5-L14C2", "src/a.ts#L12C5-L14C2"],
    // a shell variable is not a folder under the project
    ["$HOME/.zshrc", null],
    ["$XDG_CONFIG_HOME/app/config.toml", null],
    ["routes/$threadId.tsx", "routes/$threadId.tsx"],
    ["config/.caf\u00e9", "config/.caf\u00e9"],
    ["config/.cafe\u0301", "config/.cafe\u0301"],
    ["./src/**/*.ts", null],
  ])("distinguishes file paths from code and hostnames in %s", (source, candidate) => {
    expect(inlineCodeFilePathCandidate(source)).toBe(candidate);
  });
});

describe("parseMarkdownFileLink", () => {
  it("links a bare extensionless build file name", () => {
    expect(parseMarkdownFileLink("Pipfile")).toEqual({ path: "Pipfile" });
  });

  it.each([
    ["C:%5Crepo%5Cimage.png", "C:\\repo\\image.png"],
    ["app/routes/posts.$postId.tsx", "app/routes/posts.$postId.tsx"],
    ["app/(marketing)/page.tsx:12", "app/(marketing)/page.tsx"],
    ["pages/posts/%5Bid%5D.tsx", "pages/posts/[id].tsx"],
    ["~\\@work\\notes.md", "~/@work/notes.md"],
    ["docs/R&D/notes.md", "docs/R&D/notes.md"],
    ["it's.md", "it's.md"],
    ["a,b.md", "a,b.md"],
    ["hi!.md", "hi!.md"],
    ["odd/C%23.md", "odd/C#.md"],
    [".gitignore:3", ".gitignore"],
  ])("recognizes %s as a file", (href, path) => {
    expect(parseMarkdownFileLink(href)?.path).toBe(path);
  });

  it.each(["Q&A", "foo&bar", "?a=1&b=2"])("leaves %s as a non-file", (href) => {
    expect(parseMarkdownFileLink(href)).toBeNull();
  });

  it.each([
    ["docs/My%20File.md", "/workspace/project/docs/My File.md"],
    ["pages/posts/%5Bid%5D.tsx", "/workspace/project/pages/posts/[id].tsx"],
  ])("resolves the encoded inline code path %s", (code, target) => {
    const candidate = inlineCodeFilePathCandidate(code);
    expect(resolveMarkdownFileLinkTarget(candidate ?? "", "/workspace/project")).toBe(target);
  });

  it.each(["pages/posts/[id].tsx", "docs/My File (draft).md"])(
    "reads back the composer's link to %s",
    (path) => {
      const destination = /\]\((.*)\)$/.exec(serializeComposerFileLink(path))?.[1];
      expect(parseMarkdownFileLink(destination ?? "")?.path).toBe(path);
    },
  );

  // regression: #41223 names the parser rejects bare; the composer adds `./` to them
  it.each(["C#/Program.cs"])("resolves the composer's link to %s", (path) => {
    const destination = /\]\((.*)\)$/.exec(serializeComposerFileLink(path))?.[1];
    expect(resolveMarkdownFileLinkTarget(destination ?? "", "/workspace/project")).toBe(
      `/workspace/project/${path}`,
    );
  });

  it.each([
    "https://example.com/docs",
    "TODO:12",
    "me@example.com",
    "sandbox://server/share/notes.txt",
    "sandbox:/%2Fserver/share/notes.txt",
    "sandbox:/%5Cserver/share/notes.txt",
    "~\\$235/mo",
  ])("does not treat %s as a file", (href) => {
    expect(parseMarkdownFileLink(href)).toBeNull();
  });

  it("resolves a sandbox link as an absolute host path, even outside the workspace", () => {
    const href = "Sandbox:/Users/me/agent-output/example/brief%20%23final.txt#L3C2";
    expect(parseMarkdownFileLink(href)).toEqual({
      path: "/Users/me/agent-output/example/brief #final.txt",
      line: 3,
      column: 2,
    });
    expect(resolveMarkdownFileLinkTarget(href, "/Users/me/repo")).toBe(
      "/Users/me/agent-output/example/brief #final.txt:3:2",
    );
    // Copied and rendered citations percent-encode Windows backslashes.
    expect(resolveMarkdownFileLinkTarget("sandbox:C:%5CUsers%5Creport.md#L7", "C:\\work")).toBe(
      "C:\\Users\\report.md:7",
    );
  });

  // regression: #16096 relative links with non-ASCII names open as files
  it("recognizes relative paths with non-ASCII names", () => {
    expect(parseMarkdownFileLink("pastexam/線性代數/exam_易志偉.pdf")?.path).toBe(
      "pastexam/線性代數/exam_易志偉.pdf",
    );
    expect(parseMarkdownFileLink("Résumé%20final.pdf")?.path).toBe("Résumé final.pdf");
    expect(parseMarkdownFileLink("資料.備份")?.path).toBe("資料.備份");
  });

  it.each(["\u200C/home/user/reports/cases.zip", "%E2%80%8C/home/user/reports/cases.zip"])(
    "ignores a stray zero-width prefix before an absolute path in %s",
    (href) => {
      expect(resolveMarkdownFileLinkTarget(href, "/repo")).toBe("/home/user/reports/cases.zip");
    },
  );

  it("reads line ranges and opens them at their first line", () => {
    expect(parseMarkdownFileLink("/repo/src/http.ts:42-64")).toEqual({
      path: "/repo/src/http.ts",
      line: 42,
      endLine: 64,
    });
    expect(parseMarkdownFileLink("/repo/src/http.ts#L42-L64")).toEqual({
      path: "/repo/src/http.ts",
      line: 42,
      endLine: 64,
    });
  });
});

describe("extractInlineCodeSpans", () => {
  it.each([["``./a/shared.ts`` and `./b/shared.ts`", ["./a/shared.ts", "./b/shared.ts"]]])(
    "matches complete backtick delimiter runs in %s",
    (markdown, spans) => {
      expect(extractInlineCodeSpans(markdown)).toEqual(spans);
    },
  );

  it.each([
    ["~~~\n`./a/shared.ts`\n~~~\n`./b/shared.ts`", ["./b/shared.ts"]],
    ["[^`src/a/index.ts`]: ***\n`src/b/index.ts`", ["src/b/index.ts"]],
  ])("skips code spans inside code blocks in %j", (markdown, spans) => {
    expect(extractInlineCodeSpans(markdown)).toEqual(spans);
  });

  it.each([
    ["[`./a/shared.ts`](https://x.dev) `./b/shared.ts`", ["./b/shared.ts"]],
    ["![[`./a/shared.ts`](y) `./c.ts`](i.png) `./b/shared.ts`", ["./b/shared.ts"]],
  ])("skips code spans inside link and image labels in %j", (markdown, spans) => {
    expect(extractInlineCodeSpans(markdown)).toEqual(spans);
  });
});

describe("extractMarkdownLinkHrefs", () => {
  it.each([
    ["[a\n***\nb](src/a.ts) [a.ts](lib/a.ts)", ["lib/a.ts"]],
    ["[a [b](x) [c \\[d](y) [e\\]](z)", ["x", "y", "z"]],
    ["[literal](\n\n./old/a.ts)\n\n[actual](./new/a.ts)", ["./new/a.ts"]],
    ["[a]( \n \n<./old/a.ts>) [b](\n./new/a.ts)", ["./new/a.ts"]],
    ["- run `vp\n- [shared.ts](./a/shared.ts) or `b`", ["./a/shared.ts"]],
    [`See ${serializeComposerFileLink("pages/posts/[id].tsx")} now`, ["pages/posts/%5Bid%5D.tsx"]],
    ["[a](</tmp/one/a.ts >) [b]( /tmp/two/b.ts )", ["/tmp/one/a.ts ", "/tmp/two/b.ts"]],
  ])("extracts links from incomplete and nested text", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });

  it.each([
    ["```md\n- [Setup](./a/README.md)\n```\n\nSee [README.md](./b/README.md)", ["./b/README.md"]],
    ["Write `[Setup](./a/README.md)` as [README.md](./b/README.md)", ["./b/README.md"]],
  ])("skips links inside code in %s", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });

  it.each([
    [
      "[a](/x/app/(a)/page.tsx) [b](/x/app/(b)/page.tsx)",
      ["/x/app/(a)/page.tsx", "/x/app/(b)/page.tsx"],
    ],
  ])("keeps balanced parentheses in a destination like the parser: %s", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });
});

describe("resolveMarkdownFileLinkTarget", () => {
  // regression: #33625 backslash-separated relative links open the workspace file
  it.each([
    ["src/Example.cs", "C:\\repo\\src\\Example.cs"],
    ["src\\Example.cs", "C:\\repo\\src\\Example.cs"],
  ])("resolves the relative link %s against a windows cwd", (href, target) => {
    expect(resolveMarkdownFileLinkTarget(href, "C:\\repo")).toBe(target);
  });

  it("collapses ../ in a relative link against the markdown file's folder", () => {
    expect(
      resolveMarkdownFileLinkTarget("../operations/a.md:12", "/repo", "/repo/docs/internals"),
    ).toBe("/repo/docs/operations/a.md:12");
  });

  it("keeps an absolute link's ../ for the filesystem to resolve", () => {
    expect(
      resolveMarkdownFileLinkTarget("/tmp/artifacts/link/../only.txt", "/repo", "/repo/docs"),
    ).toBe("/tmp/artifacts/link/../only.txt");
  });

  it("does not treat filename line references as external schemes", () => {
    expect(resolveMarkdownFileLinkTarget("script.ts:10", "/Users/julius/project")).toBe(
      "/Users/julius/project/script.ts:10",
    );
  });

  it("maps #L line anchors to editor line suffixes", () => {
    expect(resolveMarkdownFileLinkTarget("/Users/julius/project/src/main.ts#L42C7")).toBe(
      "/Users/julius/project/src/main.ts:42:7",
    );
  });

  it("links a network path only inside the project's share", () => {
    const cwd = "\\\\server\\share";
    expect(resolveMarkdownFileLinkTarget("file://server/share/workspace-image.svg", cwd)).toBe(
      "\\\\server\\share\\workspace-image.svg",
    );
    // Opening these sent the Windows user's NTLM credentials to attacker.test.
    for (const href of ["file://attacker.test/s/x.ts", "\\\\attacker.test\\s\\x.ts"]) {
      expect(resolveMarkdownFileLinkTarget(href, cwd)).toBeNull();
    }
  });

  it("normalizes slash-prefixed windows drive paths before resolving", () => {
    expect(
      resolveMarkdownFileLinkTarget(
        "/D:/Programme/t3code/apps/web/src/components/chat/OpenInPicker.tsx#L69",
      ),
    ).toBe("D:/Programme/t3code/apps/web/src/components/chat/OpenInPicker.tsx:69");
  });
});

describe("INLINE_CODE_FILE_LINK_REGEX", () => {
  // iOS compiles the source with ICU, which reads a bare `[` inside a class as a nested set and
  // rejects the pattern: no inline code path was a file link in either iOS app.
  it("has no unescaped bracket inside a character class", () => {
    const source = INLINE_CODE_FILE_LINK_REGEX.source;
    let inClass = false;
    const nested: number[] = [];
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      if (char === "\\") index += 1;
      else if (char === "[" && inClass) nested.push(index);
      else if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
    }
    expect(nested).toEqual([]);
    expect(INLINE_CODE_FILE_LINK_REGEX.test("routes/[id]/+page.svelte")).toBe(true);
  });

  it("ignores escaped currency after ~\\ while keeping Windows home paths", () => {
    expect(INLINE_CODE_FILE_LINK_REGEX.test("~\\$235/mo")).toBe(false);
    expect(INLINE_CODE_FILE_LINK_REGEX.test("~\\@work\\notes.md")).toBe(true);
  });

  it("leaves paths that start at a shell variable as code", () => {
    expect(INLINE_CODE_FILE_LINK_REGEX.test("$HOME/.zshrc")).toBe(false);
    expect(INLINE_CODE_FILE_LINK_REGEX.test("routes/$threadId.tsx")).toBe(true);
  });

  it("rejects a rooted path with `#` or `?` in a name but keeps `#L` anchors", () => {
    expect(INLINE_CODE_FILE_LINK_REGEX.test("~/src/C#/Program.cs")).toBe(false);
    expect(INLINE_CODE_FILE_LINK_REGEX.test("/Users/me/What?.md")).toBe(false);
    expect(INLINE_CODE_FILE_LINK_REGEX.test("/home/u/a.ts#L12")).toBe(true);
  });

  it("leaves wildcard paths as inline code", () => {
    expect(INLINE_CODE_FILE_LINK_REGEX.test("/tmp/*.log")).toBe(false);
    expect(INLINE_CODE_FILE_LINK_REGEX.test("./src/**/*.ts")).toBe(false);
  });

  it.each([
    "src/routes/[id=integer]/+page.svelte",
    "src/routes/[id=integer]/+page.ts:3:5",
    "src/routes/[[lang=locale]]/+page.server.ts:3:5",
    "src/routes/[...rest=path]/+page.ts",
    "src/routes/{-$locale}/about.tsx",
    "src/routes/{-$locale}.about.tsx:3:5",
    "src/routes/files/{$}.tsx",
    "posts.{-$category}.tsx:3",
    "files.{$}.tsx#L10",
  ])("links the param route %s in inline code and markdown", (route) => {
    expect(INLINE_CODE_FILE_LINK_REGEX.test(route)).toBe(true);
    expect(parseMarkdownFileLink(route)).not.toBeNull();
  });

  it.each(["${dir}/file.ts", "${$locale}/file.ts", "${dir}.ts:3", "${$locale}.ts:3"])(
    "keeps the template expression %s out of inline code and markdown file links",
    (text) => {
      expect(INLINE_CODE_FILE_LINK_REGEX.test(text)).toBe(false);
      expect(parseMarkdownFileLink(text)).toBeNull();
    },
  );

  it("keeps bare assignments out of inline code and markdown file links", () => {
    expect(INLINE_CODE_FILE_LINK_REGEX.test("a=b/c.ts")).toBe(false);
    expect(parseMarkdownFileLink("a=b/c.ts")).toBeNull();
  });

  it("rejects repeated optional matchers without backtracking", () => {
    const text = `${"[[a=b]]".repeat(30)}/x=`;
    expect(INLINE_CODE_FILE_LINK_REGEX.test(text)).toBe(false);
    expect(parseMarkdownFileLink(text)).toBeNull();
  });

  it.each(["127.0.0.1:4176", "10.0.0.5:22", "example.com:8080", "api.example.dev:443"])(
    "leaves the host and port %s as inline code",
    (text) => {
      expect(INLINE_CODE_FILE_LINK_REGEX.test(text)).toBe(false);
      expect(isInlineCodeFileLink(text, INLINE_CODE_FILE_LINK_REGEX)).toBe(false);
    },
  );

  it("matches nested dotfiles and positioned dotfiles or build files in inline code", () => {
    expect(
      [
        "apps/web/.env",
        "config/.gitignore",
        "config/.cafe\u0301",
        ".gitignore:3",
        ".cafe\u0301:3",
        "Makefile:3",
        "Pipfile:3",
      ].filter((span) => !INLINE_CODE_FILE_LINK_REGEX.test(span)),
    ).toEqual([]);
  });

  it.each(["anthropic/claude-3.5-sonnet", "v1.2.3:10"])(
    "leaves version-like inline code %s unlinked",
    (text) => {
      expect(INLINE_CODE_FILE_LINK_REGEX.test(text)).toBe(false);
      expect(isInlineCodeFileLink(text, INLINE_CODE_FILE_LINK_REGEX)).toBe(false);
    },
  );

  it.each(["src/v1.2.ts", "./release/1.2.0", "/usr/bin/python3.12", "docker/3.12/Dockerfile#L4"])(
    "keeps explicit real path %s linkable",
    (text) => {
      expect(INLINE_CODE_FILE_LINK_REGEX.test(text)).toBe(true);
      expect(isInlineCodeFileLink(text, INLINE_CODE_FILE_LINK_REGEX)).toBe(true);
    },
  );
});

describe("absoluteFilePathMatches", () => {
  it.each([
    [`see “/tmp/dir/file.ts” now`, "/tmp/dir/file.ts"],
    [`see ‘/tmp/dir/file.ts’ now`, "/tmp/dir/file.ts"],
    [`see «/tmp/dir/file.ts» now`, "/tmp/dir/file.ts"],
    [`see „/tmp/dir/file.ts” now`, "/tmp/dir/file.ts"],
    [`see ‚/tmp/dir/file.ts‘ now`, "/tmp/dir/file.ts"],
    [`see ‛/tmp/dir/file.ts’ now`, "/tmp/dir/file.ts"],
  ])("finds %s as %s", (text, path) => {
    expect(absoluteFilePathMatches(text).map((match) => match.path)).toEqual([path]);
  });

  it.each([
    ["see C:\\Users\\me\\clip.mp4 now", "C:\\Users\\me\\clip.mp4"],
    ["see C:/Users/me/clip.mp4 now", "C:/Users/me/clip.mp4"],
  ])("finds the Windows drive path in %s", (text, path) => {
    expect(absoluteFilePathMatches(text).map((match) => match.path)).toEqual([path]);
  });

  it.each([":42", "#L42"])("links an extensionless script at %s in prose", (position) => {
    const path = `/repo/me/project/scripts/deploy${position}`;
    expect(absoluteFilePathMatches(`See ${path} now`).map((match) => match.path)).toEqual([path]);
  });

  it.each([
    ["see /repo/src/http.ts#L42 now", ["/repo/src/http.ts#L42"]],
    ["see /repo/src/http.ts#L42C7-L64 now", ["/repo/src/http.ts#L42C7-L64"]],
    ["see /repo/src/http.ts now", []],
  ])("takes a line anchor as a file position outside known roots in %s", (text, paths) => {
    expect(absoluteFilePathMatches(text).map((match) => match.path)).toEqual(paths);
  });

  it("skips drive paths on a host that cannot open them", () => {
    expect(
      absoluteFilePathMatches("see C:\\a\\b.md, file:///C:/a/b.md and /tmp/c.md", false).map(
        (match) => match.path,
      ),
    ).toEqual(["/tmp/c.md"]);
  });

  it("keeps a file URL's escapes and quotes a plain path's percent signs", () => {
    expect(
      absoluteFilePathMatches("see file:///tmp/a%20b.md and /tmp/a%20b.md").map(({ href }) => href),
    ).toEqual(["file:///tmp/a%20b.md", "/tmp/a%2520b.md"]);
  });

  it("ends a path at an ellipsis", () => {
    expect(
      absoluteFilePathMatches("see /tmp/dir/file.ts… and more").map((match) => match.path),
    ).toEqual(["/tmp/dir/file.ts"]);
  });

  it("ends a path at a dash that runs into the next word", () => {
    for (const [text, path] of [
      ["see /tmp/dir/file.ts—the handler", "/tmp/dir/file.ts"],
      ["see /tmp/dir/file.ts:12–that one", "/tmp/dir/file.ts:12"],
      ["see /tmp/dir/file.ts—", "/tmp/dir/file.ts"],
      ["see /tmp/draft—final.md now", "/tmp/draft—final.md"],
      ["see /tmp/a—b/file.ts now", "/tmp/a—b/file.ts"],
      ["see /tmp/v1.2—old/file.ts now", "/tmp/v1.2—old/file.ts"],
      ["see /tmp/a.md—b.md now", "/tmp/a.md—b.md"],
      ["see /tmp/notes.2024—draft.md now", "/tmp/notes.2024—draft.md"],
      ["see /tmp/a.md—b.md:12 now", "/tmp/a.md—b.md:12"],
      ["see /tmp/draft—final.md#L12 now", "/tmp/draft—final.md#L12"],
      ["see (/tmp/draft—final.md) now", "/tmp/draft—final.md"],
    ]) {
      expect(absoluteFilePathMatches(text!).map((match) => match.path)).toEqual([path]);
    }
  });

  it.each([
    ["see /home/u/issue#12/log.txt now", []],
    ["see /Users/me/What?.md now", []],
    ["see /tmp/*.log now", []],
    ["see /tmp/a.md—*.log now", []],
    ["see /tmp/a.md—*b.md* now", ["/tmp/a.md"]],
    ["Did you read /home/u/a.ts?", ["/home/u/a.ts"]],
    ["see file:///srv/x/a.md, or /api/a.json", ["file:///srv/x/a.md"]],
    [
      "file:///home/u/a.md,file:///home/u/b.md:3.",
      ["file:///home/u/a.md", "file:///home/u/b.md:3"],
    ],
    ["see file:////host/share/a.md now", []],
  ])("skips a path with `#`, `?` or `*` in a name in %s", (text, paths) => {
    expect(absoluteFilePathMatches(text).map((match) => match.path)).toEqual(paths);
  });
});

describe("file link label positions", () => {
  it.each(["#L141", ":141"])("ignores a position-only label %s", (label) => {
    expect(isMarkdownFileLinkLabel(label, "/repo/src/example.ts")).toBe(false);
  });

  it.each([
    [
      "see [example.ts:141](/repo/src/example.ts).",
      "see [example.ts:141](/repo/src/example.ts:141).",
    ],
    [
      "[`example.ts#L141`](</repo/a b/example.ts>)",
      "[`example.ts#L141`](</repo/a b/example.ts:141>)",
    ],
    ["[example.ts:141:5](src/example.ts)", "[example.ts:141:5](src/example.ts:141:5)"],
    ["[example.ts:12-15](src/example.ts)", "[example.ts:12-15](src/example.ts:12-15)"],
    ["[example.ts#L12-L15](src/example.ts)", "[example.ts#L12-L15](src/example.ts:12-15)"],
    ["[a(b).ts:141](/tmp/a\\(b\\).ts)", "[a(b).ts:141](/tmp/a\\(b\\).ts:141)"],
    ["[example.ts:141](</tmp/example.ts >)", "[example.ts:141](</tmp/example.ts:141 >)"],
  ])("writes the label position into %s", (source, expected) => {
    expect(markdownWithFileLinkLabelPositions(source)).toBe(expected);
  });

  it.each([
    "[example.ts:141](/repo/src/example.ts:7)",
    "[other.ts:141](/repo/src/example.ts)",
    "[#L141](/repo/src/example.ts)",
    "[example.ts:141](https://example.com/example.ts)",
    "`[example.ts:141](/repo/src/example.ts)`",
    "```\n[example.ts:141](/repo/src/example.ts)\n```",
  ])("leaves %s alone", (source) => {
    expect(markdownWithFileLinkLabelPositions(source)).toBe(source);
  });
});
