import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { APP_DIR, DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

const decodeLaunched = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

test(
  "A repository whose folder name ends in a space joins an existing task folder",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const repository = async (folder: string) => {
      const git = (...args: ReadonlyArray<string>) => runPromise(run("git", args, { cwd: folder }));
      await runPromise(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeDirectory(folder, { recursive: true })),
        ),
      );
      await git("init", "--initial-branch=main");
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
    };
    await repository(`${project}/api`);
    const started = await runPromise(
      run(
        process.execPath,
        [
          "apps/server/src/bin.ts",
          "thread",
          "start",
          project,
          "hello",
          "--worktree",
          "main",
          "--provider",
          "devReplay",
          "--model",
          "showcase",
          "--json",
          "--base-dir",
          DUME_HOME,
        ],
        { cwd: APP_DIR, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
      ).pipe(Effect.flatMap(({ stdout }) => decodeLaunched(stdout))),
    );
    // Made only now, so the new worktree does not already hold it.
    await repository(`${project}/repo `);

    await dume.open(started);
    const details = screen.getByRole("button", "Toggle thread details panel", { exact: true });
    if ((await details.getAttribute("aria-pressed")) !== "true") await details.tap();
    await screen.getByRole("button", "Other repositories...", { exact: true }).tap();
    await screen.getByRole("menuitem", "repo", { exact: true }).tap();
    await screen.getByRole("button", "Other repositories...", { exact: true }).waitFor();
    await app.screenshot("after-adding-repo");
    const row = screen.getByRole("group", { name: "Repository repo", exact: true });
    await expect(row.getByText(/^dume\//)).toBeVisible();
  },
);
