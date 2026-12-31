import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

const AUTHOR = ["-c", "user.name=Scenario", "-c", "user.email=scenario@example.invalid"];

test(
  "Worktree Repositories filter takes typing after a keyboard open",
  WEB,
  async ({ dume, app, browser, screen }) => {
    // A plain folder holding more repositories than the checklist shows without a filter.
    const folder = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(DUME_HOME, "workspaces"), { recursive: true });
        const parent = yield* fs.makeTempDirectory({
          directory: path.join(DUME_HOME, "workspaces"),
          prefix: "w-",
        });
        const folder = path.join(parent, "services");
        for (let index = 1; index <= 9; index++) {
          const repository = path.join(folder, `repo-${index}`);
          yield* fs.makeDirectory(repository, { recursive: true });
          yield* fs.writeFileString(path.join(repository, "README.md"), "");
          const git = (args: ReadonlyArray<string>) => run("git", args, { cwd: repository });
          yield* git(["init", "--quiet", "--initial-branch=main"]);
          yield* git(["add", "--all"]);
          yield* git([...AUTHOR, "commit", "--quiet", "--message", "Initial commit"]);
        }
        yield* fs.writeFileString(
          path.join(folder, "dume.json"),
          '{ "defaultThreadEnvMode": "worktree" }',
        );
        return folder;
      }),
    );
    const added = await runPromise(makeState(DUME_HOME).cli(["project", "add", folder]));
    const projectId = /Added project (\S+) /.exec(added.stdout)?.[1];
    if (!projectId) throw new Error("The fixture project was not added.");
    dume.trackProject(projectId);

    await dume.open();
    await screen.getByRole("button", /^Repositories in the new worktree/).focus();
    await browser.keyboard.press("Enter");
    const filter = browser.locator('[placeholder="Filter repositories"]');
    await filter.waitFor();
    await browser.keyboard.type("repo-9");
    await app.screenshot("typed-after-keyboard-open");
    await expect(filter).toHaveValue("repo-9");
  },
);
