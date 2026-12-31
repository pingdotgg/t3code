import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "An open thread detects a Git repository initialized in the terminal",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await runPromise(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectory({ prefix: "scenario-git-init-" })),
      ),
    );
    try {
      const added = await runPromise(
        makeState(DUME_HOME).cli(["project", "add", project, "--title", "demo"]),
      );
      const projectId = /Added project (\S+) /.exec(added.stdout)?.[1];
      if (!projectId) throw new Error("The fixture project was not added.");
      dume.trackProject(projectId);
      await dume.open("/", { threadDetailsItems: { gitActions: true } });
      await screen.getByRole("button", "New thread in demo", { exact: true }).first().tap();
      const details = screen.getByRole("button", "Toggle thread details panel", { exact: true });
      if ((await details.getAttribute("aria-pressed")) !== "true") await details.tap();
      const initialize = screen.getByRole("button", "Initialize Git", { exact: true });
      await initialize.waitFor();

      const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
      await git("init", "--initial-branch=main");
      // Initialization alone must reach the thread; the commit and switch below change only `.git`.
      await app.screenshot("after-initializing-git-in-terminal");
      await expect(initialize).toBeHidden();

      await git(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Initial commit",
      );
      await git("switch", "-c", "topic");

      await app.screenshot("after-switching-branch-in-terminal");
      // The composer and thread details each show the branch.
      await expect(
        screen.getByRole("combobox", "Branch: topic", { exact: true }).first(),
      ).toBeVisible();
    } finally {
      await runPromise(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.remove(project, { recursive: true, force: true })),
        ),
      );
    }
  },
);
