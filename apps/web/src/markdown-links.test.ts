import { describe, expect, it } from "vite-plus/test";

import {
  isLocalEditorFileHref,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  withMarkdownFileLinkLabelPosition,
} from "./markdown-links";
import {
  markdownFileCopyPaths,
  markdownFileEditorTarget,
  resolveMarkdownFileHostPath,
} from "./markdownFileHostPath";

describe("isLocalEditorFileHref", () => {
  it("accepts absolute file deep links of known editors", () => {
    for (const href of [
      "cursor://file/Users/me/repo/file.md:186",
      "vscode://file/Users/me/repo/file.md:3:7",
      "vscode-insiders://file/Users/me/repo/file.md",
      "VSCODE://file/C:/Users/me/repo/file.md:3",
    ]) {
      expect(isLocalEditorFileHref(href), href).toBe(true);
    }
  });

  it("rejects other hosts, userinfo, relative paths, and unknown schemes", () => {
    for (const href of [
      "cursor://anysphere.cursor-deeplink/prompt?text=hi",
      "vscode://user@file/Users/me/repo/file.md",
      "vscode://file:8080/Users/me/repo/file.md",
      "vscode://vscode-remote/ssh-remote+example.com/home/user/project",
      "cursor://file",
      "cursor:file/Users/me/repo/file.md",
      "foo://file/Users/me/repo/file.md",
      "zed://file/Users/me/repo/file.md",
      "javascript:alert(1)",
      "./file.md",
      "",
    ]) {
      expect(isLocalEditorFileHref(href), href).toBe(false);
    }
  });
});

describe("relative links inside a rendered host file", () => {
  it("anchor to the file's directory while workspace membership follows cwd", () => {
    const meta = resolveMarkdownFileLinkMeta("appendix.md", "/repo", "/tmp/report");
    expect(meta).toMatchObject({
      filePath: "/tmp/report/appendix.md",
      workspaceRelativePath: null,
    });
    const inline = resolveInlineCodeFileLinkMeta("Makefile:12", "/repo", "/tmp/report");
    expect(inline).toMatchObject({ filePath: "/tmp/report/Makefile", line: 12 });
    expect(resolveMarkdownFileLinkMeta("src/main.ts", "/repo", "/repo/docs")).toMatchObject({
      filePath: "/repo/docs/src/main.ts",
      workspaceRelativePath: "docs/src/main.ts",
    });
  });
});

describe("markdown link label positions", () => {
  it("uses a matching label position only when the destination has none", () => {
    const cwd = String.raw`D:\projects\repo`;
    const href = String.raw`D:\projects\repo\src\furniture\layout.js`;
    const meta = resolveMarkdownFileLinkMeta(href, cwd);
    if (!meta) throw new Error("Expected a file link");

    expect(withMarkdownFileLinkLabelPosition(meta, href, "layout.js:141")).toMatchObject({
      line: 141,
      targetPath: String.raw`D:\projects\repo\src\furniture\layout.js:141`,
    });

    const positionedHref = `${href}:42`;
    const positionedMeta = resolveMarkdownFileLinkMeta(positionedHref, cwd);
    if (!positionedMeta) throw new Error("Expected a positioned file link");
    expect(withMarkdownFileLinkLabelPosition(positionedMeta, positionedHref, "layout.js:141")).toBe(
      positionedMeta,
    );
  });

  it("keeps matching label details the destination omits", () => {
    const cwd = "/repo";
    const href = "/repo/src/example.ts:12";
    const meta = resolveMarkdownFileLinkMeta(href, cwd);
    if (!meta) throw new Error("Expected a positioned file link");

    expect(withMarkdownFileLinkLabelPosition(meta, href, "example.ts:12:5")).toMatchObject({
      line: 12,
      column: 5,
      targetPath: "/repo/src/example.ts:12:5",
    });
    expect(withMarkdownFileLinkLabelPosition(meta, href, "example.ts:12-15")).toMatchObject({
      line: 12,
      endLine: 15,
    });
  });

  it("parses a C# filename position from the matched label", () => {
    const href = "/repo/src/C%23/Program.cs";
    const meta = resolveMarkdownFileLinkMeta(href, "/repo");
    if (!meta) throw new Error("Expected a C# file link");

    expect(withMarkdownFileLinkLabelPosition(meta, href, "src/C#/Program.cs:141")).toMatchObject({
      line: 141,
      targetPath: "/repo/src/C#/Program.cs:141",
    });
  });
});

describe("resolveInlineCodeFileLinkMeta", () => {
  it("links bare filenames only when a line suffix marks them as file references", () => {
    expect(resolveInlineCodeFileLinkMeta("script.ts:10", "/Users/julius/project")).toMatchObject({
      targetPath: "/Users/julius/project/script.ts:10",
      line: 10,
    });
    expect(resolveInlineCodeFileLinkMeta("AGENTS.md", "/Users/julius/project")).toBeNull();
  });

  it("ignores hosts, ports, and versions", () => {
    expect(resolveInlineCodeFileLinkMeta("127.0.0.1:3000", "/Users/julius/project")).toBeNull();
    expect(resolveInlineCodeFileLinkMeta("localhost:3000", "/Users/julius/project")).toBeNull();
    expect(
      resolveInlineCodeFileLinkMeta("example.com/index.html", "/Users/julius/project"),
    ).toBeNull();
    expect(resolveInlineCodeFileLinkMeta("example.com:8080", "/Users/julius/project")).toBeNull();
    expect(resolveInlineCodeFileLinkMeta("10.0.0.1:80:1", "/Users/julius/project")).toBeNull();
    expect(
      resolveInlineCodeFileLinkMeta("localhost/index.html", "/Users/julius/project"),
    ).toBeNull();
    expect(
      resolveInlineCodeFileLinkMeta("example.uk/index.html", "/Users/julius/project"),
    ).toBeNull();
  });
});

describe("chat file chip paths", () => {
  const cwd = String.raw`C:\Users\alice\project`;

  it("opens and copies the indexed file for a bare filename, preserving its line and column", async () => {
    const meta = resolveMarkdownFileLinkMeta("user.ts:261:7", cwd);
    if (!meta) throw new Error("Expected a file link");
    const hostPath = await resolveMarkdownFileHostPath({
      meta,
      cwd,
      findWorkspaceMatch: async () => "src/discord/events/user.ts",
    });

    expect(markdownFileEditorTarget(meta, hostPath)).toBe(
      String.raw`C:\Users\alice\project\src\discord\events\user.ts:261:7`,
    );
    expect(markdownFileCopyPaths(meta, hostPath, cwd)).toEqual({
      fullPath: String.raw`C:\Users\alice\project\src\discord\events\user.ts:261:7`,
      relativePath: "src/discord/events/user.ts:261:7",
    });
  });
});
