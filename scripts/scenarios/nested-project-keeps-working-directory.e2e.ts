import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Moving a thread to a nested project keeps its project folder selectable",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("repo", { "plugin/README.md": "Plugin\n" });
    const { cli } = makeState(T3_HOME);
    await runPromise(cli(["project", "add", `${project}/plugin`, "--title", "Plugin"]));
    const thread = await t3.thread({ project, title: "Nested workspace", messages: ["Start"] });
    await t3.open(thread);
    await screen.getByRole("combobox", "Thread worktree").tap();
    await screen.getByRole("option", /repo ·/).tap();
    await screen.getByRole("combobox", "Thread project").tap();
    await screen.getByRole("option", "Plugin", { exact: true }).tap();
    await expect(screen.getByRole("combobox", "Thread worktree")).toHaveText(/plugin/);
    await screen.getByRole("combobox", "Thread worktree").tap();
    await app.screenshot("nested-project-workspace");
    await expect(screen.getByRole("option", /plugin ·/)).toBeVisible();
  },
);
