import { describe, expect, it } from "vite-plus/test";

import { editorsForWorkspace, workspaceMarkerPaths } from "./workspaceEditors";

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
});
