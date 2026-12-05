import { workspaceRelativeFilePath } from "./path.ts";
import { describe, expect, it } from "vite-plus/test";
import { serializeComposerFileLink } from "./composerTrigger.ts";
import {
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  resolveMarkdownFileLink,
  resolveMarkdownFileLinkTarget,
} from "./markdownLinks.ts";

import {
  inlineCodeFilePathCandidate,
  isMarkdownFileLinkLabel,
  parseMarkdownFileLink,
  parseObsidianNavigationHref,
} from "./markdownLinks.ts";

describe("parseObsidianNavigationHref", () => {
  it.each([
    "obsidian://open?vault=Example%20Vault",
    "obsidian://open?vault=Example&file=notes%2FExample.md%23Overview&paneType=tab",
    "obsidian://open?path=%2Ftmp%2FExample%20Vault%2FExample.md",
    "obsidian://adv-uri?vault=Example&filepath=notes%2FExample.md&heading=Overview",
    "obsidian://adv-uri?vault=Example&filepath=Example.md&block=example",
    "obsidian://adv-uri?vault=Example&filename=Example&line=2&column=3&offset=4",
  ])("preserves encoded navigation destinations in %s", (href) => {
    expect(parseObsidianNavigationHref(href)).toBe(href);
  });

  it("normalizes the scheme before Markdown sanitization", () => {
    expect(parseObsidianNavigationHref("ObSiDiAn://open?vault=Example")).toBe(
      "obsidian://open?vault=Example",
    );
  });

  it.each([
    "not a URL",
    "https://open?vault=Example",
    "unknown://open?vault=Example",
    "obsidian://new?vault=Example&file=Example",
    "obsidian://daily?vault=Example",
    "obsidian://open/other?vault=Example",
    "obsidian://user:password@open?vault=Example",
    "obsidian://open:123?vault=Example",
    "obsidian://open?vault=Example#fragment",
    "obsidian://open",
    "obsidian://adv-uri?vault=Example",
    "obsidian://adv-uri?filepath=",
    "obsidian://open?vault=Example&vault=Other",
    ...[
      "data",
      "mode",
      "commandid",
      "commandname",
      "clipboard",
      "append",
      "prepend",
      "x-success",
      "uid",
    ].map((key) => `obsidian://adv-uri?filepath=Example&${key}=value`),
  ])("rejects unsupported actions, parameters and URL shapes in %s", (href) => {
    expect(parseObsidianNavigationHref(href)).toBeNull();
  });
});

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
    ["src/a.ts#section", null],
    ["C#/a.cs#L10", null],
    ["src/a.ts#L10-L20-extra", null],
    [String.raw`C:\My Files\a.ts#section`, null],
    ["origin/main", null],
    ["z-ai/glm-5.3", null],
    ["share/man/ls.1", "share/man/ls.1"],
    ["docker/Dockerfile", "docker/Dockerfile"],
    ["src/main.ts/", null],
    ["./patches/", "./patches/"],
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
    // regression: #46241 consecutive spaces stay inside one path
    [String.raw`C:\My  Folder\notes.md#L10-L20`, String.raw`C:\My  Folder\notes.md#L10-L20`],
    [String.raw`\\server\Team  Share\notes.md`, String.raw`\\server\Team  Share\notes.md`],
    ["/Users/me/Path  Test/notes.md", "/Users/me/Path  Test/notes.md"],
    ["/Users/me/tool  --fast notes.md", null],
    ["\\\\server name\\share\\Guide Notes.md", null],
    ["\\\\server\\Guide Notes.md", null],
    ["~/Videos/clips/<thread-slug>/shot.png", null],
    ["clips/<name>.mp4", null],
  ])("distinguishes file paths from code and hostnames in %s", (source, candidate) => {
    expect(inlineCodeFilePathCandidate(source)).toBe(candidate);
  });

  it.each(["src/a.ts", String.raw`C:\My Files\a.ts`])(
    "recognizes inline GitHub line ranges in %s like colon ranges",
    (path) => {
      const anchored = `${path}#L10-L20`;
      expect(inlineCodeFilePathCandidate(anchored)).toBe(anchored);
      expect(resolveMarkdownFileLink(anchored, "/work")).toEqual(
        resolveMarkdownFileLink(`${path}:10-20`, "/work"),
      );
      expect(resolveMarkdownFileLink(anchored, "/work")).toMatchObject({
        position: { line: 10, endLine: 20 },
      });
    },
  );
});

describe("parseMarkdownFileLink", () => {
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
  ])("recognizes %s as a file", (href, path) => {
    expect(parseMarkdownFileLink(href)?.path).toBe(path);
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
    "/chat/settings#L3",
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
  });

  // regression: #48823 Codex writes Windows sandbox links without a slash before the drive
  it("resolves a sandbox link to a Windows drive path written without a leading slash", () => {
    const expected = { path: "C:/t3-repro/sandbox-link-probe.md" };
    expect(parseMarkdownFileLink("sandbox:/C:/t3-repro/sandbox-link-probe.md")).toEqual(expected);
    expect(parseMarkdownFileLink("sandbox:C:/t3-repro/sandbox-link-probe.md")).toEqual(expected);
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
    ["[`example`](https://example.com/`/tmp/other/main.ts`)", ["example", "/tmp/current/main.ts"]],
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
  ])("skips code spans inside code blocks in %j", (markdown, spans) => {
    expect(extractInlineCodeSpans(markdown)).toEqual(spans);
  });
});

describe("extractMarkdownLinkHrefs", () => {
  it.each(["\n\n", "\n \t\n", "\r\r"])(
    "ends an unfinished label before a blank line %j after a backslash",
    (breaks) => {
      expect(
        extractMarkdownLinkHrefs(
          "Example [unfinished\\" + breaks + "](./old/a.ts)\n\nOpen [a.ts](./new/a.ts).",
        ),
      ).toEqual(["./new/a.ts"]);
    },
  );

  it.each([
    ["[".repeat(32_000), []],
    ["[a](<foo)bar> invalid [b](ok)", ["<foo", "ok"]],
    ["[[[nested](src/main.ts) [unfinished", ["src/main.ts"]],
    ["![x [a.ts](src/a.ts)](img.png) [a.ts](lib/a.ts)", ["img.png", "lib/a.ts"]],
    ["[a\n# heading\nb](src/a.ts) [a.ts](lib/a.ts)", ["lib/a.ts"]],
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
    [`See ${serializeComposerFileLink("pages/posts/[id].tsx")} now`, ["pages/posts/%5Bid%5D.tsx"]],
    ["[a](</tmp/one/a.ts >) [b]( /tmp/two/b.ts )", ["/tmp/one/a.ts ", "/tmp/two/b.ts"]],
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
    ["[a](./a.ts\f) [b](./b.ts\v) [c](ok)", ["./a.ts", "./b.ts", "ok"]],
    ['[a](\f./one/a.ts\v"title"\f) and [b](./two/a.ts)', ["./one/a.ts", "./two/a.ts"]],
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

  it("decodes escaped spaces in a file URL that also holds a literal percent", () => {
    expect(
      resolveMarkdownFileLink("file:///C:/My%20Folder/100%/notes.md#L10-L20", "C:/"),
    ).toMatchObject({
      targetPath: "C:/My Folder/100%/notes.md:10",
      position: { path: "C:/My Folder/100%/notes.md", line: 10, endLine: 20 },
    });
    expect(resolveMarkdownFileLinkTarget("file:///tmp/My%20Folder/100%25%/a%2520b.md")).toBe(
      "/tmp/My Folder/100%%/a%20b.md",
    );
    expect(resolveMarkdownFileLinkTarget("file:///tmp/100%/notes%FF.md#L10")).toBe(
      "/tmp/100%/notes%FF.md:10",
    );
  });

  it("opens an explicit file URL to an extensionless file outside known roots", () => {
    expect(resolveMarkdownFileLink("file:///nix/store/test/bin/tool#L10-L20")).toMatchObject({
      targetPath: "/nix/store/test/bin/tool:10",
      position: { path: "/nix/store/test/bin/tool", line: 10, endLine: 20 },
    });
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
});
