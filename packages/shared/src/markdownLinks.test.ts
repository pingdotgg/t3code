import { workspaceRelativeFilePath } from "./path.ts";
import { describe, expect, it } from "vite-plus/test";
import { serializeComposerFileLink } from "./composerTrigger.ts";
import {
  INLINE_CODE_FILE_LINK_REGEX,
  absoluteFilePathMatches,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  inlineCodeFilePathCandidate,
  isInlineCodeFileLink,
  isMarkdownFileLinkLabel,
  parseMarkdownFileLink,
  resolveMarkdownFileLinkTarget,
} from "./markdownLinks.ts";

describe("isMarkdownFileLinkLabel", () => {
  // regression: #15509 descriptive labels are not mistaken for the linked file name
  it.each([
    ["validates the input", "/repo/src/example.ts:12", false],
    ["example.ts:12", "/repo/src/example.ts:12", true],
    ["example.ts:99", "/repo/src/example.ts:12", false],
    ["example.ts:12-20", "/repo/src/example.ts:12-20", true],
    ["example.ts:12-20", "/repo/src/example.ts:12", false],
    ["src/main.ts#L10-L20", "/repo/src/main.ts#L10-L20", true],
    ["main.ts#L42C7", "/repo/src/main.ts:42:7", true],
    ["src/main.ts#L10-L20", "/repo/src/main.ts#L10", false],
    ["src/main.ts:10#L20", "/repo/src/main.ts:10", false],
    ["C#/Program.cs#L10", "./C%23/Program.cs#L10", true],
    ["src/main.ts#L10", "./src/main.ts%23L10", true],
    ["draft.md ", "/tmp/draft.md%20", true],
    [" draft.md  ", "./%20draft.md%20%20", true],
    [" draft.md ", "/tmp/draft.md", true],
  ])("classifies %s for %s", (label, href, expected) => {
    expect(isMarkdownFileLinkLabel(label, href)).toBe(expected);
  });
});

describe("inlineCodeFilePathCandidate", () => {
  // regression: #13909 model ids in inline code do not become file chips
  it.each([
    ["src\\main.ts", "src/main.ts"],
    ["allocator.cc:217", "allocator.cc:217"],
    ["src/http.ts:42-64", "src/http.ts:42-64"],
    ["http.ts:42-64", "http.ts:42-64"],
    ["origin/main", null],
    ["z-ai/glm-5.3", null],
    ["share/man/ls.1", "share/man/ls.1"],
    ["docker/Dockerfile", "docker/Dockerfile"],
    ["src/main.ts/", null],
    ["./patches/", "./patches/"],
    ["api/Pipfile", "api/Pipfile"],
    // punctuation that names a file in a link destination is syntax in code
    ["!dist/index.js", null],
    ["src/a.ts,src/b.ts", null],
    ["make&&./run.sh", null],
    ["docs/R&D/notes.md", null],
    ["odd/C%23.md", null],
    // regression: #30757 an agent's shortened path is not a file
    ["/tmp/claude-1000/...", null],
    ["/tmp/claude-1000/...:12", null],
    ["/tmp/.../scratchpad/notes.md", null],
    ["~/projects/…/notes.md", null],
    ["src/.../main.ts", null],
    // regression: #22181 a `:line` suffix does not make an extensionless basename a file
    ["I/W217:220", null],
    ["bin/run:12", null],
    ["docs/README:12", "docs/README:12"],
    ["./bin/run:12", "./bin/run:12"],
    ["src/資料.備份:12", "src/資料.備份:12"],
    ["src/foo.c++:12", "src/foo.c++:12"],
    // regression: #47935 a bare root is not a folder chip
    ["~/", null],
    ["./", null],
    ["../", null],
    ["/", null],
    // regression: #37740 absolute paths with spaces are files, commands are not
    ["/Users/me/Path Test/notes with spaces.md", "/Users/me/Path Test/notes with spaces.md"],
    ["~/Library/Mobile Documents/notes.md", "~/Library/Mobile Documents/notes.md"],
    [
      "/Users/me/Library/CloudStorage/OneDrive-Org/Alex/Partners/Acme/Finance Use Cases/working/2026-11-16 message - draft.md",
      "/Users/me/Library/CloudStorage/OneDrive-Org/Alex/Partners/Acme/Finance Use Cases/working/2026-11-16 message - draft.md",
    ],
    ["cd /tmp && ls", null],
    ["/usr/bin/python3 -m venv .venv", null],
    ["/usr/local/bin/node server.js", null],
    ["/usr/bin/env python3 foo.py", null],
    ["/opt/homebrew/bin/python3 manage.py", null],
    ["/bin/echo hello world.txt", null],
    ["~/bin/run tests.sh", null],
    ["/Users/me/notes with spaces.md", "/Users/me/notes with spaces.md"],
    [
      "\\\\server\\share\\Project\\Guide Notes.md:10-20",
      "\\\\server\\share\\Project\\Guide Notes.md:10-20",
    ],
    ["\\\\server\\Shared Docs\\Guide.md", "\\\\server\\Shared Docs\\Guide.md"],
    ["\\\\server name\\share\\Guide Notes.md", null],
    ["\\\\server\\Guide Notes.md", null],
    ["~/Videos/clips/<thread-slug>/shot.png", null],
    ["clips/<name>.mp4", null],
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
    ["</D:/Programme/t3code/ChatMarkdown.tsx:1>", "D:/Programme/t3code/ChatMarkdown.tsx"],
    ["file://localhost/home/me/notes.md", "/home/me/notes.md"],
    ["app/routes/posts.$postId.tsx", "app/routes/posts.$postId.tsx"],
    ["src/routes/+page.svelte", "src/routes/+page.svelte"],
    ["app/(marketing)/page.tsx:12", "app/(marketing)/page.tsx"],
    ["pages/posts/%5Bid%5D.tsx", "pages/posts/[id].tsx"],
    ["+page.svelte", "+page.svelte"],
    ["[id].tsx", "[id].tsx"],
    ["/\\server\\share\\x.ts", "/\\server\\share\\x.ts"],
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

  it.each([
    "app/routes/posts.$postId.tsx",
    "pages/posts/[id].tsx",
    "docs/My File (draft).md",
    "@scope/package.json",
    "$postId.tsx",
  ])("reads back the composer's link to %s", (path) => {
    const destination = /\]\((.*)\)$/.exec(serializeComposerFileLink(path))?.[1];
    expect(parseMarkdownFileLink(destination ?? "")?.path).toBe(path);
  });

  // regression: #41223 names the parser rejects bare; the composer adds `./` to them
  it.each([
    "C#/Program.cs",
    "docs/R&D/notes.md",
    "docs/Bob's notes.md",
    "docs/a,b.ts",
    "docs/100%.md",
    "docs/why?.md",
    "icon@2x.png",
  ])("resolves the composer's link to %s", (path) => {
    const destination = /\]\((.*)\)$/.exec(serializeComposerFileLink(path))?.[1];
    expect(resolveMarkdownFileLinkTarget(destination ?? "", "/workspace/project")).toBe(
      `/workspace/project/${path}`,
    );
  });

  it.each([
    "https://example.com/docs",
    "/chat/settings#section",
    "TODO:12",
    "patches",
    "me@example.com",
    "foo(bar)",
    "$HOME",
    "/tmp/claude-1000/...",
    "/tmp/claude-1000/....:12",
    "/tmp/claude-1000/%2E%2E%2E",
    "\\foo.ts",
    "sandbox://server/share/notes.txt",
    "sandbox:/%2Fserver/share/notes.txt",
    "sandbox:/%5Cserver/share/notes.txt",
    "sandbox:/tmp/bad%00name.txt",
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

  it("recognizes a relative folder that ends in a slash", () => {
    expect(parseMarkdownFileLink("patches/")).toEqual({ path: "patches/" });
    expect(parseMarkdownFileLink("docs/My%20Folder/")?.path).toBe("docs/My Folder/");
  });

  // regression: #16096 relative links with non-ASCII names open as files
  it("recognizes relative paths with non-ASCII names", () => {
    expect(parseMarkdownFileLink("pastexam/線性代數/exam_易志偉.pdf")?.path).toBe(
      "pastexam/線性代數/exam_易志偉.pdf",
    );
    expect(parseMarkdownFileLink("Résumé%20final.pdf")?.path).toBe("Résumé final.pdf");
    expect(parseMarkdownFileLink("資料.備份")?.path).toBe("資料.備份");
  });

  it("accepts conventional extensionless names with or without a position", () => {
    expect(parseMarkdownFileLink("Makefile")).toEqual({ path: "Makefile" });
    expect(parseMarkdownFileLink("Dockerfile:8")).toEqual({ path: "Dockerfile", line: 8 });
    expect(parseMarkdownFileLink("/srv/app/Makefile")).toEqual({ path: "/srv/app/Makefile" });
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

  it("reads positions from suffixes and line anchors", () => {
    expect(parseMarkdownFileLink("/Users/julius/project/src/main.ts#L42C7")).toEqual({
      path: "/Users/julius/project/src/main.ts",
      line: 42,
      column: 7,
    });
    expect(parseMarkdownFileLink("file://server/share/src/main.ts#L42C7")).toMatchObject({
      path: "\\\\server\\share\\src\\main.ts",
      line: 42,
      column: 7,
    });
  });
});

describe("workspaceRelativeFilePath", () => {
  // regression: #12449 workspace root links resolve to "."
  it.each([
    ["/repo/project", "/repo/project", "."],
    ["C:/", "c:/", "."],
    ["/repo/project/a.ts", undefined, null],
  ])("relates %s to %s", (path, workspaceRoot, relativePath) => {
    expect(workspaceRelativeFilePath(path, workspaceRoot)).toBe(relativePath);
  });
});

describe("extractInlineCodeSpans", () => {
  it.each([
    ['[example](https://example.com "`/tmp/other/main.ts`")', ["/tmp/current/main.ts"]],
    ["[`example`](https://example.com/`/tmp/other/main.ts`)", ["/tmp/current/main.ts"]],
  ])("ignores backticks in accepted link tails: %s", (link, spans) => {
    expect(extractInlineCodeSpans(`${link} and \`/tmp/current/main.ts\``)).toEqual(spans);
  });

  it.each([
    ["``./a/shared.ts`` and `./b/shared.ts`", ["./a/shared.ts", "./b/shared.ts"]],
    ["``a ` b`` and `./b/shared.ts`", ["a ` b", "./b/shared.ts"]],
    ["``unclosed and `./b/shared.ts`", ["./b/shared.ts"]],
    ["\\``./a/shared.ts` and `./b/shared.ts`", ["./a/shared.ts", "./b/shared.ts"]],
    ["`a\\` and `./b/shared.ts`", ["a\\", "./b/shared.ts"]],
    ["`unclosed\n`./b/shared.ts`", ["./b/shared.ts"]],
  ])("matches complete backtick delimiter runs in %s", (markdown, spans) => {
    expect(extractInlineCodeSpans(markdown)).toEqual(spans);
  });

  it.each([
    [
      "Use `` ``` `` to open a fence, then edit `./a/shared.ts` and `./b/shared.ts`",
      ["```", "./a/shared.ts", "./b/shared.ts"],
    ],
    ["```x``` then `./a/shared.ts`", ["x", "./a/shared.ts"]],
    ["~~~\n`./a/shared.ts`\n~~~\n`./b/shared.ts`", ["./b/shared.ts"]],
    ["````md\n```ts\n`./a/shared.ts`\n```\n````\n`./b/shared.ts`", ["./b/shared.ts"]],
    ["```\n    ```\n`./a/shared.ts`\n```\n`./b/shared.ts`", ["./b/shared.ts"]],
    [
      "```diff\n- ```\n```\nEdit `./a/shared.ts` and `./b/shared.ts`",
      ["./a/shared.ts", "./b/shared.ts"],
    ],
    ["> ```\n> `./a/shared.ts`\nEdit `./b/shared.ts`", ["./b/shared.ts"]],
    [
      "- ~~~\n  example\n\nEdit `./a/shared.ts` and `./b/shared.ts`",
      ["./a/shared.ts", "./b/shared.ts"],
    ],
    ["Step\n2. ~~~\n   `./a/shared.ts`", ["./a/shared.ts"]],
    ["1. Step\n    ```\r\n    `./a/shared.ts`\r\n    ```\r\n`./b/shared.ts`", ["./b/shared.ts"]],
    ["    ```\n    `./a/shared.ts`\n    ```\n\n`./b/shared.ts`", ["./b/shared.ts"]],
    ["Example\n\n    `src/a/index.ts`\n\nOpen `src/b/index.ts`", ["src/b/index.ts"]],
    ["\r\t`src/a/index.ts`\r\rOpen `src/b/index.ts`", ["src/b/index.ts"]],
    ["Example\n    `src/a/index.ts`\n\n    `src/b/index.ts`", ["src/a/index.ts"]],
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
    ["[".repeat(32_000), []],
    ["[a](<foo)bar> invalid [b](ok)", ["<foo", "ok"]],
    ["[[[nested](src/main.ts) [unfinished", ["src/main.ts"]],
    ["![x [a.ts](src/a.ts)](img.png) [a.ts](lib/a.ts)", ["img.png", "lib/a.ts"]],
    ["[a\n# heading\nb](src/a.ts) [a.ts](lib/a.ts)", ["lib/a.ts"]],
    ["[a\n===\nb](src/a.ts) [a.ts](lib/a.ts)", ["lib/a.ts"]],
    ["> [a\n> ---\n> b](src/a.ts) [a.ts](lib/a.ts)", ["lib/a.ts"]],
    ["[a\n***\nb](src/a.ts) [a.ts](lib/a.ts)", ["lib/a.ts"]],
    ["[a\nb](src/a.ts)\n===\n\n- [c](lib/a.ts)", ["src/a.ts", "lib/a.ts"]],
    [
      "[![a](a.png)](src/index.ts) [![b](b.png)](lib/index.ts)",
      ["a.png", "src/index.ts", "b.png", "lib/index.ts"],
    ],
    [String.raw`[\![a](a.png)](src/index.ts) [label!](ok)`, ["a.png", "ok"]],
    ["See [the [docs] guide](docs/guide.md) and [[1]](src/a.ts)", ["docs/guide.md", "src/a.ts"]],
    ["[a [b](x) [c \\[d](y) [e\\]](z)", ["x", "y", "z"]],
    ["[a [b]\n\nc](src/a.ts) [outer [inner]()](src/b.ts)", []],
    ["[literal](\n\n./old/a.ts)\n\n[actual](./new/a.ts)", ["./new/a.ts"]],
    ["[a]( \n \n<./old/a.ts>) [b](\n./new/a.ts)", ["./new/a.ts"]],
    ["- run `vp\n- [shared.ts](./a/shared.ts) or `b`", ["./a/shared.ts"]],
    [`See ${serializeComposerFileLink("pages/posts/[id].tsx")} now`, ["pages/posts/%5Bid%5D.tsx"]],
  ])("extracts links from incomplete and nested text", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });

  it.each([
    ["```md\n- [Setup](./a/README.md)\n```\n\nSee [README.md](./b/README.md)", ["./b/README.md"]],
    ["Write `[Setup](./a/README.md)` as [README.md](./b/README.md)", ["./b/README.md"]],
    ["[a `b](./a/README.md)` [c](./b/README.md)", ["./b/README.md"]],
    ["[`code`](./a/README.md) and [x](<./b/a`b`.md>)", ["./a/README.md", "./b/a`b`.md"]],
    ["`unclosed [a](./a/README.md)\n\nand` [b](./b/README.md)", ["./a/README.md", "./b/README.md"]],
    ["~~~\n[a](./a/README.md)\n\n~~~\n[b](./b/README.md)", ["./b/README.md"]],
    ["Type `` ``` `` then [a](./a/README.md)", ["./a/README.md"]],
    ["\\``[a](./a/README.md)` [b](./b/README.md)", ["./b/README.md"]],
    ["```\n```js\n[a](./a/README.md)\n```\n[b](./b/README.md)", ["./b/README.md"]],
    ["- ```\n  [a](./a/README.md)\n  ```\n\n[b](./b/README.md)", ["./b/README.md"]],
    ["> ```\n> [a](./a/README.md)\n> ```\n\n[b](./b/README.md)", ["./b/README.md"]],
    ["- ```\n  [a](./a/README.md)\n\n[b](./b/README.md)", ["./b/README.md"]],
  ])("skips links inside code in %s", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });

  it.each([
    ["\t[a](src/a.ts)\r\n\r\n    [b](src/b.ts)\r\n[c](src/c.ts)", ["src/c.ts"]],
    ["- Item\n\n      [a](src/a.ts)\n\n  [b](src/b.ts)", ["src/b.ts"]],
    [">     [a](src/a.ts)\n>\n> [b](src/b.ts)", ["src/b.ts"]],
    ["Paragraph\n    [a](src/a.ts)\n\n    [b](src/b.ts)", ["src/a.ts"]],
    ["    [a](src/a.ts)\r\rOpen [b](src/b.ts)", ["src/b.ts"]],
    ["Intro\r\r    [a](src/a.ts)\r\nOpen [b](src/b.ts)", ["src/b.ts"]],
    [
      "[^n]: Intro\n\n    [a](src/a.ts)\n\n        [code](src/code.ts)\n\nSee [^n] and [b](src/b.ts)",
      ["src/a.ts", "src/b.ts"],
    ],
    ["a | b\n-- | --\n    [a](src/a.ts) | hi\n\n[b](src/b.ts)", ["src/b.ts"]],
    ["a | b\n-- | --\nrow | row\n    [a](src/a.ts) | hi\n\n[b](src/b.ts)", ["src/b.ts"]],
    [
      "-     [code](src/code.ts)\n-      [a](src/a.ts)\n- \t\t[b](src/b.ts)",
      ["src/a.ts", "src/b.ts"],
    ],
    [
      "-      Example\n\n      [a](src/a.ts)\n\n          [code](src/code.ts)\n- [b](src/b.ts)",
      ["src/a.ts", "src/b.ts"],
    ],
    [
      "-      [index.ts](src/a/index.ts) | heading\n      -- | --\n\n[index.ts](src/b/index.ts)\n\n-      [notes](src/notes.ts)",
      ["src/b/index.ts", "src/notes.ts"],
    ],
    [
      "-       first\n\n        -      [index.ts](src/a/index.ts) | heading\n              -- | --\n\n[index.ts](src/b/index.ts)",
      ["src/b/index.ts"],
    ],
    [
      "> -      [index.ts](src/a/index.ts)\n>       heading continuation\n>       ===\n\n[index.ts](src/b/index.ts)",
      ["src/b/index.ts"],
    ],
    [
      "[^a\u00a0b]: Intro\n\n    [index.ts](src/a/index.ts)\n\nSee [^a\u00a0b] and [index.ts](src/b/index.ts)",
      ["src/a/index.ts", "src/b/index.ts"],
    ],
  ])("excludes indented code destinations in %j", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });

  it.each([
    [
      String.raw`[one](<./a/doc\> final.ts>) [two](<./b/doc\> final.ts>)`,
      [String.raw`./a/doc\> final.ts`, String.raw`./b/doc\> final.ts`],
    ],
    [
      String.raw`[one](<./a/doc\\> "title") [two](<./b/doc\\> (title))`,
      [String.raw`./a/doc\\`, String.raw`./b/doc\\`],
    ],
    [
      String.raw`[bad](<./x/dir\> text) [one](<./a/doc\\\> final.ts> "title") [two](<./b/doc\< final.ts>)`,
      [String.raw`./a/doc\\\> final.ts`, String.raw`./b/doc\< final.ts`],
    ],
    [
      "[a](/x/app/(a)/page.tsx) [b](/x/app/(b)/page.tsx)",
      ["/x/app/(a)/page.tsx", "/x/app/(b)/page.tsx"],
    ],
    ['[a](/tmp/a(1).txt "title") after', ["/tmp/a(1).txt"]],
    ["[a.ts](a/a.ts (first)) [a.ts](b/a.ts (second))", ["a/a.ts", "b/a.ts"]],
    [
      String.raw`[a](<a/a.ts> (escaped \(first\) and \\)) [b](b/a.ts (second))`,
      ["a/a.ts", "b/a.ts"],
    ],
    [
      "[a](a.ts (nested (title))) [b](b.ts (missing close) [c](c.ts (blank\n\nline)) [d](ok)",
      ["ok"],
    ],
    [`[a](a.ts "it's a title") [b](b.ts 'a "quoted" title') [c](ok)`, ["a.ts", "b.ts", "ok"]],
    [`[a.ts](src/a.ts "say \\"hello\\"") [a.ts](lib/a.ts)`, ["src/a.ts", "lib/a.ts"]],
    [`[a](a.ts 'it\\'s') [b](b.ts "ends in \\\\") [c](ok)`, ["a.ts", "b.ts", "ok"]],
    [`[a](a.ts "unclosed \\") [b](b.ts)`, ["b.ts"]],
    [`[a](a.ts "mixed') [b](b.ts)`, ["b.ts"]],
    [`[a](a.ts "it's\n\n[b](lib/a.ts)")`, ["lib/a.ts"]],
    ["[a](a(b(c))d) [b](ok)", ["a(b(c))d", "ok"]],
    ["[a](x\\)y) [b](x\\(y)", ["x\\)y", "x\\(y"]],
    ["[a](unclosed(paren) [b](ok)", ["ok"]],
    ["[a](" + "(".repeat(32) + "x" + ")".repeat(32) + ")", ["(".repeat(32) + "x" + ")".repeat(32)]],
    ["[a](" + "(".repeat(33) + "x" + ")".repeat(33) + ") [b](ok)", ["ok"]],
  ])("keeps balanced parentheses in a destination like the parser: %s", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });

  it.each([
    [
      "[left](./left\u00a0folder/a.ts) and [right](./right/a.ts)",
      ["./left\u00a0folder/a.ts", "./right/a.ts"],
    ],
    ["[a](./a.ts\f) [b](./b.ts\v) [c](ok)", ["ok"]],
    [
      "[left](./left/a.ts\u00a0) and [right](./right/a.ts\u00a0)",
      ["./left/a.ts\u00a0", "./right/a.ts\u00a0"],
    ],
    ["[x](./a\0b.ts)", ["./a\0b.ts"]],
  ])("ends bare destinations only at ASCII whitespace in %j", (markdown, hrefs) => {
    expect(extractMarkdownLinkHrefs(markdown)).toEqual(hrefs);
  });
});

describe("resolveMarkdownFileLinkTarget", () => {
  it("resolves a relative folder with a trailing slash against cwd", () => {
    expect(resolveMarkdownFileLinkTarget("patches/", "/repo/project")).toBe(
      "/repo/project/patches/",
    );
    expect(resolveMarkdownFileLinkTarget("patches", "/repo/project")).toBeNull();
  });

  // regression: #33625 backslash-separated relative links open the workspace file
  it.each([
    ["src/Example.cs", "C:\\repo\\src\\Example.cs"],
    ["src\\Example.cs", "C:\\repo\\src\\Example.cs"],
    ["src%5CExample.cs", "C:\\repo\\src\\Example.cs"],
    ["src\\Example.cs:3", "C:\\repo\\src\\Example.cs:3"],
  ])("resolves the relative link %s against a windows cwd", (href, target) => {
    expect(resolveMarkdownFileLinkTarget(href, "C:\\repo")).toBe(target);
  });

  it("keeps a backslash in a relative link that already names a file", () => {
    expect(resolveMarkdownFileLinkTarget("./foo%5Cbar.ts", "/repo")).toBe("/repo/foo\\bar.ts");
  });

  it("keeps a final nonbreaking space in the path, before a line anchor too", () => {
    expect(resolveMarkdownFileLinkTarget("./a.ts\u00a0", "/repo")).toBe("/repo/a.ts\u00a0");
    expect(resolveMarkdownFileLinkTarget("./a.ts\u00a0#L3", "/repo")).toBe("/repo/a.ts\u00a0:3");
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

  it("ignores external urls", () => {
    expect(resolveMarkdownFileLinkTarget("https://example.com/docs")).toBeNull();
    expect(resolveMarkdownFileLinkTarget("//cdn.example.com/clip.mp4", "/workspace")).toBeNull();
  });

  it("does not double-decode file URLs", () => {
    expect(resolveMarkdownFileLinkTarget("file:///Users/julius/project/file%2520name.md")).toBe(
      "/Users/julius/project/file%20name.md",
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

  it("keeps an encoded final space in the absolute target", () => {
    expect(resolveMarkdownFileLinkTarget("/tmp/repo/file.ts%20", "/tmp/repo")).toBe(
      "/tmp/repo/file.ts ",
    );
  });

  it("normalizes slash-prefixed windows drive paths before resolving", () => {
    expect(
      resolveMarkdownFileLinkTarget(
        "/D:/Programme/t3code/apps/web/src/components/chat/OpenInPicker.tsx#L69",
      ),
    ).toBe("D:/Programme/t3code/apps/web/src/components/chat/OpenInPicker.tsx:69");
  });

  it("decodes an encoded drive colon in a file uri before dropping its slash", () => {
    expect(resolveMarkdownFileLinkTarget("file:///c%3A/Users/x/shot.png")).toBe(
      "c:/Users/x/shot.png",
    );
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
