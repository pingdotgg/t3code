import { describe, expect, it } from "vite-plus/test";

import { editorsForTarget, workspaceMarkers, type EditorTarget } from "./workspaceEditors";

const availableEditors = ["vscode", "obsidian"] as const;
const markerPaths = (target: EditorTarget) =>
  workspaceMarkers({ availableEditors, target }).map(({ path }) => path);

const offersObsidian = (input: {
  readonly target: EditorTarget;
  readonly vault?: string;
  readonly platform?: "darwin" | "linux";
}) =>
  editorsForTarget({
    availableEditors,
    target: input.target,
    platform: input.platform ?? "linux",
    markerEntries: markerPaths(input.target).map((path) =>
      path === `${input.vault}/.obsidian` ? { kind: "directory" } : null,
    ),
  }).includes("obsidian");

describe("workspace editors", () => {
  it("checks every enclosing directory for a vault, nearest first", () => {
    expect(markerPaths({ path: "/notes/work/", isFile: false })).toEqual([
      "/notes/work/.obsidian",
      "/notes/.obsidian",
      "/.obsidian",
    ]);
    expect(markerPaths({ path: "~/notes/Daily.md", isFile: true })).toEqual([
      "~/notes/.obsidian",
      "~/.obsidian",
    ]);
    expect(markerPaths({ path: "C:\\notes\\Daily.md", isFile: true })).toEqual([
      "C:\\notes\\.obsidian",
      "C:\\.obsidian",
    ]);
    expect(markerPaths({ path: "\\\\host\\share\\notes", isFile: false })).toEqual([
      "\\\\host\\share\\notes\\.obsidian",
      "\\\\host\\share\\.obsidian",
    ]);
    expect(markerPaths({ path: "/notes/../tmp/report.md", isFile: true })).toEqual([]);
    expect(markerPaths({ path: "/notes/script.py", isFile: true })).toEqual([]);
  });

  it("offers Obsidian for folders and native files anywhere inside a vault", () => {
    const vault = "/notes";
    const target = (path: string, isFile: boolean) =>
      offersObsidian({ vault, target: { path, isFile } });

    expect(target("/notes", false)).toBe(true);
    expect(target("/notes/work/project", false)).toBe(true);
    expect(target("/notes/work/project/board.canvas", true)).toBe(true);
    expect(target("/notes/work/Daily.MD", true)).toBe(true);
    expect(target("/notes/script.py", true)).toBe(false);
    expect(target("/notes/.gitignore", true)).toBe(false);
    expect(target("/notes-archive/Daily.md", true)).toBe(false);
  });

  it("offers Obsidian outside a vault only for Markdown files on macOS", () => {
    const readme = { path: "/repo/README.md", isFile: true };
    expect(offersObsidian({ target: readme, platform: "darwin" })).toBe(true);
    expect(offersObsidian({ target: readme, platform: "linux" })).toBe(false);
    expect(
      offersObsidian({ target: { path: "/repo/logo.png", isFile: true }, platform: "darwin" }),
    ).toBe(false);
    expect(offersObsidian({ target: { path: "/repo", isFile: false }, platform: "darwin" })).toBe(
      false,
    );
  });
});
