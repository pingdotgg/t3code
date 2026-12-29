// oxlint-disable effecttsgo/node-builtin-import -- The scenario creates a sibling folder beside the project.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Workspace import finds a valid workspace file after a broken one",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("Workspace imports", {
      "a-old.code-workspace": "{ this file is incomplete",
      "b-team.code-workspace": JSON.stringify({
        folders: [{ path: "../shared", name: "Shared docs" }],
      }),
    });
    await NodeFSP.mkdir(NodePath.join(project, "..", "shared"));

    await t3.open("/settings/projects");
    await screen.getByRole("button", "Project scope: All projects").tap();
    await screen.getByRole("menuitemradio", /^Workspace imports/).tap();
    await screen.getByRole("button", "Add folder", { exact: true }).waitFor();
    try {
      await expect(screen.getByRole("button", "Add Shared docs to the project")).toBeVisible();
    } finally {
      await app.screenshot("workspace-import-suggestions");
    }
  },
);
