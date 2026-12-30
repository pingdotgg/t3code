import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

test(
  "An index error after recording a commit does not reuse its message",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");
    await git("config", "core.hooksPath", ".git/hooks");
    const input = { project, title: "Partial commit", messages: ["Start"] };
    // Replay advertises only its default until discovery publishes the named recordings.
    const thread = await dume.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return dume.thread(input);
    });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hook = `${project}/.git/hooks/post-commit`;
        // Hold the real index after Git has recorded the commit, before Dum-E syncs the selected paths.
        yield* fs.writeFileString(
          hook,
          '#!/bin/sh\n: > "$(git rev-parse --absolute-git-dir)/index.lock"\n',
        );
        yield* fs.chmod(hook, 0o755);
        yield* fs.writeFileString(`${project}/first.txt`, "Include now\n");
        yield* fs.writeFileString(`${project}/later.txt`, "Include later\n");
      }),
    );

    await dume.open(thread, { threadDetailsItems: { gitActions: true } });
    const openCommit = async () => {
      await screen.getByRole("button", "Git action options").tap();
      await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
      await screen.getByRole("button", "Open later.txt in editor").waitFor();
    };
    await openCommit();
    await screen.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("checkbox", "Include later.txt").tap();
    const message = screen.getByPlaceholder("Leave empty to auto-generate");
    await message.fill("Commit the first file");
    await screen.getByRole("button", "Commit", { exact: true }).tap();
    await screen.getByText(/^Committed [0-9a-f]+$|^Action failed$/).waitFor();
    const failure = screen.getByRole("dialog", "Action failed", { exact: true });
    if (await failure.isVisible()) {
      await failure.getByRole("button", "Dismiss notification", { exact: true }).tap();
      await failure.waitFor({ state: "detached" });
    }
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.remove(`${project}/.git/index.lock`, { force: true }),
      ),
    );
    if ((await git("log", "-1", "--format=%s")).stdout.trim() !== "Commit the first file") {
      throw new Error("Git did not record the first commit");
    }
    await openCommit();
    await app.screenshot("message-after-commit-with-index-error");
    expect(await message.inputValue()).toBe("");
  },
);
