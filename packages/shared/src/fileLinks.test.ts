import { describe, expect, it } from "vite-plus/test";
import {
  buildFileLinkParentSuffixByPath,
  parseFileUrlHref,
  splitFilePathPosition,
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
  ])("preserves suffixes for $paths", ({ paths, suffixes }) => {
    expect([...buildFileLinkParentSuffixByPath(paths)]).toEqual(suffixes);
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
  ])("splits %s%s", (path, hash, expected) => {
    expect(splitFilePathPosition(path, hash)).toEqual(expected);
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
    ["src/index.ts:12", "/home/jane/project", "/home/jane/project/src/index.ts:12"],
    ["./reports/draft.md:2", "/home/jane/project", "/home/jane/project/reports/draft.md:2"],
    [
      "../operations/00_development.md:12:3",
      "/repo/docs/internals",
      "/repo/docs/operations/00_development.md:12:3",
    ],
    ["a/./b/../c.ts", "/repo", "/repo/a/c.ts"],
    ["docs/internals/../", "/repo", "/repo/docs/"],
    ["../../../../outside.md", "docs/internals", "../../outside.md"],
    [String.raw`..\README.md`, String.raw`C:\repo\docs`, String.raw`C:\repo\README.md`],
    ["..\\", String.raw`C:\repo\docs`, "C:\\repo\\"],
    [String.raw`..\..\b.ts`, "C:/a", String.raw`C:\b.ts`],
    [
      String.raw`..\..\b.ts`,
      String.raw`\\?\UNC\server\share\a`,
      String.raw`\\?\UNC\server\share\b.ts`,
    ],
    ["../../b.ts", "//server/share/a", "//server/share/b.ts"],
    [String.raw`../\evil\share\x.txt`, "/repo", String.raw`/repo/../\evil\share\x.txt`],
    ["../b", "//server//share/a", "//server//share/a/../b"],
    ["../b", "//./a", "//./a/../b"],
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
});
