// @effect-diagnostics nodeBuiltinImport:off -- Lay out the folders a workspace file lists.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Workspace import skips a folder that was replaced with a file",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("Workspace imports", {
      "team.code-workspace": JSON.stringify({
        folders: [
          { path: "../old-notes", name: "Old notes" },
          { path: "../shared", name: "Shared" },
        ],
      }),
    });
    const oldNotes = NodePath.join(project, "..", "old-notes");
    await NodeFSP.mkdir(oldNotes);
    await NodeFSP.mkdir(NodePath.join(project, "..", "shared"));
    await NodeFSP.rmdir(oldNotes);
    await NodeFSP.writeFile(oldNotes, "These notes now live in a file.");

    await t3.open("/settings/projects");
    await screen.getByRole("button", "Project scope: All projects").tap();
    await screen.getByRole("menuitemradio", /^Workspace imports/).tap();
    await screen.getByRole("button", "Add Shared to the project").waitFor();
    await app.screenshot("workspace-import-suggestions");

    await expect(screen.getByRole("button", "Add Old notes to the project")).toBeHidden();
  },
);
