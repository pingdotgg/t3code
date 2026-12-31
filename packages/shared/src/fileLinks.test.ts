import { describe, expect, it } from "vite-plus/test";
import {
  buildFileLinkParentSuffixByPath,
  fileLinkLabel,
  fileLinkLabelParts,
  parseFileUrlHref,
  splitFilePathPosition,
  resolveMarkdownLinkPath,
  resolvePathLinkTarget,
} from "./fileLinks.ts";

describe("buildFileLinkParentSuffixByPath", () => {
  it.each([
    {
      paths: ["/repo/src/index.ts", "/repo/test/index.ts"],
      suffixes: [
        ["/repo/src/index.ts", "repo/src"],
        ["/repo/test/index.ts", "repo/test"],
      ],
    },
    {
      paths: ["/repo/a/src/index.ts", "/repo/b/src/index.ts"],
      suffixes: [
        ["/repo/a/src/index.ts", "a/src"],
        ["/repo/b/src/index.ts", "b/src"],
      ],
    },
    {
      paths: [
        "/repo/a/pkg/lib/src/x.ts",
        "/other/app/src/x.ts",
        "/lib/src/x.ts",
        "/repo/b/pkg/lib/src/x.ts",
        "/repo/c/lib/src/x.ts",
        "/x.ts",
      ],
      suffixes: [
        ["/repo/a/pkg/lib/src/x.ts", "a/pkg/lib/src"],
        ["/other/app/src/x.ts", "app/src"],
        ["/lib/src/x.ts", "lib/src"],
        ["/repo/b/pkg/lib/src/x.ts", "b/pkg/lib/src"],
        ["/repo/c/lib/src/x.ts", "c/lib/src"],
      ],
    },
    {
      paths: ["/a/Cafe\u0301/src/re\u0301s.ts", "/b/Café/src/rés.ts", "/b/Café/src/re\u0301s.ts"],
      suffixes: [
        ["/a/Cafe\u0301/src/re\u0301s.ts", "a/Café/src"],
        ["/b/Café/src/rés.ts", "b/Café/src"],
        ["/b/Café/src/re\u0301s.ts", "b/Café/src"],
      ],
    },
    {
      paths: ["C:\\app\\src\\x.ts", "C:/app/src/x.ts", "/repo/a\\b//x.ts/", "/src/x.ts"],
      suffixes: [
        ["C:/app/src/x.ts", "app/src"],
        ["/repo/a\\b//x.ts/", "repo/a\\b"],
        ["/src/x.ts", "src"],
      ],
    },
  ])("preserves suffixes for $paths", ({ paths, suffixes }) => {
    expect([...buildFileLinkParentSuffixByPath(paths)]).toEqual(suffixes);
  });
});

describe("fileLinkLabelParts", () => {
  it.each([
    { file: { path: "/repo/src/app.ts" }, folder: undefined, parts: ["app.ts"] },
    { file: { path: "/repo/src/app.ts", line: 12 }, folder: "repo/src", parts: ["app.ts", "12"] },
    {
      file: { path: "/repo/L1.ts", line: 3, endLine: 40 },
      folder: undefined,
      parts: ["L1.ts", "3", "40"],
    },
    {
      file: { path: "/repo/a b.ts", line: 7, column: 9 },
      folder: undefined,
      parts: ["a b.ts", "7"],
    },
  ])("finds the name and lines in the label of $file", ({ file, folder, parts }) => {
    const label = fileLinkLabel(file, new Map(folder ? [[file.path, folder]] : []));
    expect(fileLinkLabelParts(label).map((part) => label.slice(part.start, part.end))).toEqual(
      parts,
    );
  });
});

describe("parseFileUrlHref", () => {
  it.each([
    [
      "file:///D:/Programme/t3code/OpenInPicker.tsx#L69",
      "D:/Programme/t3code/OpenInPicker.tsx",
      "#L69",
    ],
    ["file://localhost/home/me/notes.md", "/home/me/notes.md", ""],
  ])("parses %s", (href, path, hash, localHostname?: string) => {
    expect(parseFileUrlHref(href, localHostname)).toEqual({ path, hash });
  });
});

describe("splitFilePathPosition", () => {
  it.each([
    ["src/main.ts:12:5", "", { path: "src/main.ts", line: 12, column: 5 }],
    ["src/main.ts", "#L18C2", { path: "src/main.ts", line: 18, column: 2 }],
    ["src/main.ts:42-64", "", { path: "src/main.ts", line: 42, endLine: 64 }],
    ["src/main.ts:42–64", "", { path: "src/main.ts", line: 42, endLine: 64 }],
    ["src/main.ts", "#L12C5-L14C2", { path: "src/main.ts", line: 12, column: 5, endLine: 14 }],
    ["src/main.ts", "#L42–L64", { path: "src/main.ts", line: 42, endLine: 64 }],
  ])("splits %s%s", (path, hash, expected) => {
    expect(splitFilePathPosition(path, hash)).toEqual(expected);
  });
});

describe("resolveMarkdownLinkPath", () => {
  it.each([
    ["../operations/a.md", "/repo/docs/internals", "/repo/docs/operations/a.md"],
    ["./a/./b/../c/", "/repo/docs/", "/repo/docs/a/c/"],
    [String.raw`..\..\b.ts`, String.raw`C:\repo\a`, String.raw`C:\b.ts`],
    ["../x.ts", String.raw`\\server\share\a`, String.raw`\\server\share\x.ts`],
  ])("collapses %s against %s", (path, baseDir, expected) => {
    expect(resolveMarkdownLinkPath(path, baseDir)).toBe(expected);
  });

  it.each([
    // Above the root there is no folder to name, and a share's host must not change.
    ["../../../b.ts", "/repo/a", "/repo/a/../../../b.ts"],
    ["../../x.ts", String.raw`\\server\share\a`, String.raw`\\server\share\a\..\..\x.ts`],
    // Collapsed, this would read as a network path, which Windows signs in to.
    [String.raw`../\evil\share\x.txt`, "/repo", String.raw`/repo/../\evil\share\x.txt`],
  ])("leaves %s against %s uncollapsed", (path, baseDir, expected) => {
    expect(resolveMarkdownLinkPath(path, baseDir)).toBe(expected);
  });

  // An absolute or home target is not joined to anything, so a symlinked `link/..` in it
  // still reaches the filesystem.
  it.each([
    "/tmp/artifacts/link/../only.txt",
    String.raw`C:\artifacts\link\..\only.txt`,
    "~/link/../only.txt",
  ])("returns %s as written", (path) => {
    expect(resolveMarkdownLinkPath(path, "/repo/docs")).toBe(path);
  });
});

describe("resolvePathLinkTarget", () => {
  // regression: #21199 Windows terminal file links resolve against a Windows cwd
  it.each([
    [
      String.raw`src\index.ts:12:7`,
      String.raw`C:\Users\Jane Doe\project`,
      String.raw`C:\Users\Jane Doe\project\src\index.ts:12:7`,
    ],
    [
      String.raw`./.\src\index.ts:12:7`,
      String.raw`C:\Users\Jane Doe\project`,
      String.raw`C:\Users\Jane Doe\project\src\index.ts:12:7`,
    ],
    // On POSIX `\` is a valid filename character, so leading `.\` must stay intact.
    [
      String.raw`.\src\index.ts:12`,
      "/home/jane/project",
      String.raw`/home/jane/project/.\src\index.ts:12`,
    ],
    ["src/index.ts:12", "/home/jane/project", "/home/jane/project/src/index.ts:12"],
    ["./reports/draft.md:2", "/home/jane/project", "/home/jane/project/reports/draft.md:2"],
    ["~/notes.md:3", "/root/project", "/root/notes.md:3"],
    ["~/notes.md:3", "/rootfs/project", "~/notes.md:3"],
    // A terminal path keeps `..`: through a symlinked `link` it names a file the text does not.
    ["link/../only.txt", "/workspace", "/workspace/link/../only.txt"],
  ])("resolves %s using the connected environment cwd %s", (path, cwd, expected) => {
    expect(resolvePathLinkTarget(path, cwd)).toBe(expected);
  });

  it("keeps Windows absolute paths with forward slashes unchanged", () => {
    expect(
      resolvePathLinkTarget("C:/Users/julius/project/src/main.ts:12", "C:\\Users\\julius\\project"),
    ).toBe("C:/Users/julius/project/src/main.ts:12");
  });

  // regression: #19627 Windows home paths match case-insensitively
  it.each([["C:\\users\\alice\\project", "C:\\users\\alice\\notes.md:3"]])(
    "resolves home paths against the Windows cwd %s",
    (cwd, expected) => {
      expect(resolvePathLinkTarget("~/notes.md:3", cwd)).toBe(expected);
    },
  );

  // regression: #56152 a home two levels under /home is not the folder below /home
  it("expands home paths against the host's home folder when it is known", () => {
    expect(
      resolvePathLinkTarget(
        "~/.claude/CLAUDE.md:4",
        "/home/acme/alice/code/agent",
        "/home/acme/alice",
      ),
    ).toBe("/home/acme/alice/.claude/CLAUDE.md:4");
  });
});
