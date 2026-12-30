import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "The worktree checklist excludes a repository that has no commits",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const folder = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspaces = path.join(DUME_HOME, "workspaces");
        yield* fs.makeDirectory(workspaces, { recursive: true });
        const folder = yield* fs.makeTempDirectory({ directory: workspaces, prefix: "services-" });
        const api = path.join(folder, "api");
        const scratch = path.join(folder, "scratch");
        yield* fs.makeDirectory(api);
        yield* fs.makeDirectory(scratch);
        yield* fs.writeFileString(
          path.join(folder, "dume.json"),
          '{"defaultThreadEnvMode":"worktree"}',
        );
        yield* run("git", ["init", "--quiet", "--initial-branch=main"], { cwd: api });
        yield* run("git", ["init", "--quiet", "--initial-branch=main"], { cwd: scratch });
        yield* run(
          "git",
          [
            "-c",
            "user.name=Scenario",
            "-c",
            "user.email=scenario@example.invalid",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Initial commit",
          ],
          { cwd: api },
        );
        return folder;
      }),
    );
    const added = await runPromise(makeState(DUME_HOME).cli(["project", "add", folder]));
    const projectId = /Added project (\S+) /.exec(added.stdout)?.[1];
    if (!projectId) throw new Error("The fixture project was not added.");
    dume.trackProject(projectId);

    await dume.open();
    await screen.getByRole("button", /^Repositories in the new worktree/).click();
    await screen.getByRole("menuitemcheckbox", "api").waitFor();
    await app.screenshot("default-repositories");
    await expect(
      browser.locator('[role="menuitemcheckbox"][aria-checked="true"]').getByText("scratch"),
    ).toBeHidden();
  },
);
