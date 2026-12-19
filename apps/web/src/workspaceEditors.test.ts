import { describe, expect, it } from "vite-plus/test";

import {
  editorsForTarget,
  editorsForWorkspace,
  workspaceEditorTarget,
  workspaceMarkerPaths,
} from "./workspaceEditors";

describe("workspace editors", () => {
  it("checks for the vault folder at the workspace root", () => {
    expect(workspaceMarkerPaths("/home/me/notes/")).toEqual(["/home/me/notes/.obsidian"]);
    expect(workspaceMarkerPaths("C:\\Users\\me\\notes")).toEqual([
      "C:\\Users\\me\\notes\\.obsidian",
    ]);
  });

  it("offers an installed Obsidian only when the vault folder is a directory", () => {
    const installed = ["vscode", "obsidian", "file-manager"] as const;
    expect(editorsForWorkspace(installed, [{ kind: "directory" }])).toEqual(installed);
    expect(editorsForWorkspace(installed, [{ kind: "file", byteLength: 0 }])).toEqual([
      "vscode",
      "file-manager",
    ]);
    expect(editorsForWorkspace(installed, [])).toEqual(["vscode", "file-manager"]);
    expect(editorsForWorkspace(["vscode"], [{ kind: "directory" }])).toEqual(["vscode"]);
  });
  it("opens Obsidian on the vault root and native files inside it, nothing else", () => {
    const editors = ["vscode", "obsidian"] as const;
    const target = (path: string, isFile: boolean) =>
      editorsForTarget(editors, workspaceEditorTarget({ path, workspaceRoot: "/notes", isFile }));

    expect(target("/notes/", false)).toEqual(editors);
    expect(target("/notes/daily", false)).toEqual(["vscode"]);
    expect(target("/notes/Daily.MD", true)).toEqual(editors);
    expect(target("/notes/board.canvas", true)).toEqual(editors);
    expect(target("/notes/script.py", true)).toEqual(["vscode"]);
    expect(target("/notes/.gitignore", true)).toEqual(["vscode"]);
    expect(target("/notes/md", true)).toEqual(["vscode"]);
    expect(target("/tmp/report.md", true)).toEqual(["vscode"]);
    expect(target("/notes-archive/Daily.md", true)).toEqual(["vscode"]);
    expect(target("/notes/../tmp/report.md", true)).toEqual(["vscode"]);
  });
});
