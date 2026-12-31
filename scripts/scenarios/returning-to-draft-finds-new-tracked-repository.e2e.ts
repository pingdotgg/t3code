/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "Returning to a draft offers a new worktree after a tracked folder becomes a Git repository",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const root = await runPromise(
      FileSystem.FileSystem.use((fs) => fs.makeTempDirectory({ prefix: "tracked-git-" })),
    );
    await using _folders = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          FileSystem.FileSystem.use((fs) => fs.remove(root, { recursive: true, force: true })),
        ),
    };
    const workspace = `${root}/workspace`;
    const tracked = `${root}/service`;
    await runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.makeDirectory(workspace).pipe(Effect.andThen(fs.makeDirectory(tracked))),
      ),
    );
    const added = await runPromise(
      makeState(DUME_HOME).cli([
        "project",
        "add",
        workspace,
        "--track",
        tracked,
        "--title",
        "demo",
      ]),
    );
    const projectId = /Added project (\S+) /.exec(added.stdout)?.[1];
    if (!projectId) throw new Error("The scenario project was not added");
    dume.trackProject(projectId);

    await dume.open("/");
    const workspacePicker = browser
      .locator('[data-composer-shortcut~="composer.workspace"]:visible')
      .first();
    await screen.getByRole("textbox").fill("Review the service");
    await browser.locator('[aria-label^="Run context:"][aria-label$="Current checkout"]').waitFor();
    await workspacePicker.waitFor({ state: "hidden" });

    const git = (...args: string[]) => runPromise(run("git", args, { cwd: tracked }));
    await git("init", "--quiet", "--initial-branch=main");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "Initial commit",
    );
    await browser.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      return null;
    });

    try {
      await expect(workspacePicker).toBeVisible();
      await workspacePicker.tap();
      const newWorktree = browser
        .locator('[role="option"], [role="menuitemradio"]')
        .filter({ hasText: "New worktree" });
      await expect(newWorktree).toBeVisible();
      await expect(newWorktree).toBeEnabled();
      await newWorktree.tap();
      await expect(workspacePicker).toContainText("New worktree");
    } finally {
      await app.screenshot("draft-after-the-tracked-folder-gains-its-first-commit");
    }
  },
);
