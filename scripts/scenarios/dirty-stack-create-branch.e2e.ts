/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "A dirty suggested stack tip offers Create feature branch",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("stack-tip");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const git = (args: ReadonlyArray<string>) => run("git", args, { cwd: project });
        const remote = `${project}.git`;
        yield* run("git", ["init", "--bare", "--initial-branch=main", remote]);
        yield* git(["remote", "add", "origin", remote]);
        yield* git(["push", "--set-upstream", "origin", "main"]);
        for (const branch of ["feature/first", "feature/top"]) {
          yield* git(["checkout", "-b", branch]);
          yield* fs.writeFileString(`${project}/README.md`, `${branch}\n`);
          yield* git(["add", "README.md"]);
          yield* git([
            "-c",
            "user.name=Scenario",
            "-c",
            "user.email=scenario@example.invalid",
            "commit",
            "-m",
            branch,
          ]);
        }
        yield* fs.writeFileString(`${project}/README.md`, "New uncommitted change\n");
      }),
    );
    const thread = await t3.thread({ project, title: "Dirty stack tip", messages: ["first"] });
    await t3.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    if (
      !(await browser.evaluate(() => document.querySelector("[data-thread-details-card]") !== null))
    ) {
      await screen.getByRole("button", "Toggle thread details panel").tap();
    }
    await expect(
      screen.getByRole("button", "Create feature branch", { exact: true }),
    ).toBeEnabled();
    await app.screenshot("dirty-stack-create-branch");
  },
);
