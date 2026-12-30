/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "The worktree draft can include a tracked repository after its first commit",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const repository = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectory({ directory: DUME_HOME, prefix: "services-" });
        const repository = path.join(folder, "api");
        yield* fs.makeDirectory(repository);
        yield* fs.writeFileString(
          path.join(folder, "dume.json"),
          '{"defaultThreadEnvMode":"local"}',
        );
        yield* run("git", ["init", "--initial-branch=main"], { cwd: repository });
        const { stdout } = yield* makeState(DUME_HOME).cli(["project", "add", folder]);
        const projectId = /Added project (\S+) /.exec(stdout)?.[1];
        if (!projectId) throw new Error("The fixture project was not added");
        dume.trackProject(projectId);
        return repository;
      }),
    );
    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request = typeof data === "string" ? JSON.parse(data) : null;
        if (request?.tag === "workspace.listFolders") {
          const read = (event: MessageEvent) => {
            const frames = [JSON.parse(String(event.data))].flat();
            if (
              frames.some(
                (frame) =>
                  frame._tag === "Exit" &&
                  frame.requestId === request.id &&
                  frame.exit.value?.folders?.some(
                    (folder: { name: string; hasCommits?: boolean }) =>
                      folder.name === "api" && folder.hasCommits === false,
                  ),
              )
            ) {
              document.documentElement.dataset.worktreeFoldersRead = "true";
              this.removeEventListener("message", read);
            }
          };
          this.addEventListener("message", read);
        }
        send.call(this, data);
      };
    });

    await dume.open();
    await browser.locator('html[data-worktree-folders-read="true"]').waitFor();
    const workspace = screen.getByRole("combobox", "Workspace", { exact: true });
    await workspace.waitFor();

    await runPromise(
      run(
        "git",
        [
          "-c",
          "user.name=Scenario",
          "-c",
          "user.email=scenario@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "Initial commit",
        ],
        { cwd: repository },
      ),
    );

    // The draft reads the folders once in Current checkout, so entering New worktree is the
    // only read after the commit.
    await workspace.tap();
    await screen.getByRole("option", "New worktree", { exact: true }).tap();
    const repositories = screen.getByRole("button", /^Repositories in the new worktree/);
    await app.screenshot("repository-after-first-commit");
    await expect(repositories).toBeVisible();
    await repositories.tap();
    await expect(screen.getByRole("menuitemcheckbox", "api", { exact: true })).toBeVisible();
  },
);
