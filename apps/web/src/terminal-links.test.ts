import { describe, expect, it } from "vite-plus/test";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";

import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalUrl,
  resolveTerminalLinkTarget,
  terminalAppPathTarget,
  type TerminalBufferLineLike,
} from "@t3tools/terminal-ghostty/links";

function createBufferLine(text: string, isWrapped = false): TerminalBufferLineLike {
  return {
    isWrapped,
    translateToString: (trimRight = false) => (trimRight ? text.replace(/\s+$/u, "") : text),
  };
}

describe("extractTerminalLinks", () => {
  it.each([
    ["see https://example.com/foo(bar).", ["https://example.com/foo(bar)"]],
    ["(https://example.com)", ["https://example.com"]],
    ["**https://example.com**", ["https://example.com"]],
    ["[docs](https://example.com/a?b=1#c) more", ["https://example.com/a?b=1#c"]],
    ["on http://[::1]:3000/", ["http://[::1]:3000/"]],
    ["https://example.com/a。次", ["https://example.com/a"]],
  ])("finds the URLs in %j", (line, urls) => {
    const links = extractTerminalLinks(line);
    expect(links.map((link) => link.text)).toEqual(urls);
    expect(links.every((link) => link.kind === "url" && isTerminalUrl(link.text))).toBe(true);
  });

  it.each([
    ["modified:   src/config/url.zig", ["src/config/url.zig"]],
    ["Edit src/main.ts.", ["src/main.ts"]],
    ["Loading /usr/share/foo...", ["/usr/share/foo"]],
    ["cd ../..", ["../.."]],
    ["cat ~/.config/app `./b.txt`", ["~/.config/app", "./b.txt"]],
    ["(@scope/pkg/src/a.ts, docs/b.md)", ["@scope/pkg/src/a.ts", "docs/b.md"]],
    ["src/app/(home)/[[...slug]]/page.tsx", ["src/app/(home)/[[...slug]]/page.tsx"]],
    ["routes/$id.tsx", ["routes/$id.tsx"]],
    ["گزارش‌ها/界.md", ["گزارش‌ها/界.md"]],
    [String.raw`C:\repo\a.ts:3`, [String.raw`C:\repo\a.ts:3`]],
  ])("finds the paths in %j", (line, paths) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual(paths);
  });

  it.each([
    ["src/a.ts:3:7 - error", "src/a.ts:3:7"],
    ["src/a.ts:12:const x = 1", "src/a.ts:12"],
    ["src/a.ts:const x = 1", "src/a.ts"],
    ["src/a.ts(3,7): error", "src/a.ts:3:7"],
    ["a.ts:3:7: error", "a.ts:3:7"],
    ["a.cs(3,7): error", "a.cs:3:7"],
    ["    at main (/repo/a.js:2:9)", "/repo/a.js:2:9"],
    ["    at file:///repo/a%20b.mjs:2:9", "file:///repo/a%20b.mjs#L2C9"],
    ['  File "main.py", line 12, in f', "main.py:12"],
    ["./run.sh: line 3: foo", "./run.sh:3"],
    ["run.sh: line 3: foo", "run.sh:3"],
    ["in /srv/index.php on line 4", "/srv/index.php:4"],
  ])("reads the position next to the path in %j", (line, text) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual([text]);
  });

  it.each([
    ["open 'my dir/a.txt'", ["my dir/a.txt", "dir/a.txt"]],
    ["/My App/src/a.test.ts:3 bad", ["/My App/src/a.test.ts:3", "/My", "App/src/a.test.ts:3"]],
    [
      String.raw`C:\My App\a.ts:3 bad`,
      [String.raw`C:\My App\a.ts:3`, String.raw`C:\My`, String.raw`App\a.ts:3`],
    ],
    ["cp /bin/foo src/b.ts", ["/bin/foo src/b.ts", "/bin/foo", "src/b.ts"]],
  ])("offers the spaced path in %j before the paths inside it", (line, paths) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual(paths);
  });

  it.each(["// a comment", "s3://bucket/key.txt", "Node.js is fast", "at 12:30:45", "README"])(
    "finds no link in %j",
    (line) => {
      expect(extractTerminalLinks(line)).toEqual([]);
    },
  );
});

describe("collectWrappedTerminalLinkLine", () => {
  it("reconstructs a wrapped line from any physical row", () => {
    const firstSegment = "see https://example.com/a";
    const secondSegment = "/bc?x=1";
    const lines = [
      createBufferLine("prompt> "),
      createBufferLine(firstSegment),
      createBufferLine(secondSegment, true),
      createBufferLine("done"),
    ];

    const fromFirstRow = collectWrappedTerminalLinkLine(2, (index) => lines[index]);
    const fromWrappedRow = collectWrappedTerminalLinkLine(3, (index) => lines[index]);

    expect(fromFirstRow).toEqual({
      text: `${firstSegment}${secondSegment}`,
      segments: [
        {
          bufferLineNumber: 2,
          text: firstSegment,
          startIndex: 0,
          endIndex: firstSegment.length,
        },
        {
          bufferLineNumber: 3,
          text: secondSegment,
          startIndex: firstSegment.length,
          endIndex: firstSegment.length + secondSegment.length,
        },
      ],
    });
    expect(fromWrappedRow).toEqual(fromFirstRow);
  });
});

describe("resolvePathLinkTarget", () => {
  it.each([["src/main.ts", "/repo/src/main.ts"]])(
    "preserves a TypeScript compiler location on %s",
    (path, target) => {
      const text = `${path}(42,7)`;
      const links = extractTerminalLinks(`${text}: error TS2322: Type mismatch`);
      expect(links).toEqual([{ kind: "path", text: `${path}:42:7`, start: 0, end: path.length }]);
      expect(resolveTerminalLinkTarget(links[0]?.text ?? "", "/repo")).toBe(`${target}:42:7`);
    },
  );
});

describe("terminalAppPathTarget", () => {
  const workspaceRoot = "/home/dev/.t3/worktrees/sample/project-123";

  it("opens a clicked home-relative workspace root as the file explorer", () => {
    const [link] = extractTerminalLinks("~/.t3/worktrees/sample/project-123");
    const target = resolvePathLinkTarget(link?.text ?? "", workspaceRoot);
    expect(terminalAppPathTarget(target, workspaceRoot)).toEqual({ kind: "files" });
  });

  it("accepts a trailing slash on the clicked workspace root", () => {
    expect(terminalAppPathTarget(`${workspaceRoot}/`, workspaceRoot)).toEqual({ kind: "files" });
  });

  it("reveals a workspace directory through a relative file-panel path", () => {
    expect(terminalAppPathTarget(`${workspaceRoot}/src`, workspaceRoot)).toEqual({
      kind: "file",
      path: "src",
    });
  });

  it("keeps file line positions separate from the workspace-relative path", () => {
    expect(terminalAppPathTarget(`${workspaceRoot}/src/main.ts:42`, workspaceRoot)).toEqual({
      kind: "file",
      path: "src/main.ts",
      line: 42,
    });
  });

  it("keeps host paths outside the workspace absolute", () => {
    expect(terminalAppPathTarget("/tmp/report.txt", workspaceRoot)).toEqual({
      kind: "file",
      path: "/tmp/report.txt",
    });
  });

  it("does not confuse a sibling workspace with the active root", () => {
    const sibling = `${workspaceRoot}-other/src`;
    expect(terminalAppPathTarget(sibling, workspaceRoot)).toEqual({
      kind: "file",
      path: sibling,
    });
  });
});
