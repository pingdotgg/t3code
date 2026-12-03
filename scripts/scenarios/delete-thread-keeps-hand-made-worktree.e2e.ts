import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Deleting a thread keeps the uncommitted work in a worktree the user made",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("myproj");
    const worktree = `${project}-feature`;
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("worktree", "add", worktree, "-b", "feature-x");
    const readme = `${worktree}/README.md`;
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(readme, "wip\n")),
    );
    await browser.setViewport({ width: 1280, height: 800 });

    await t3.open("/");
    await browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
      .first()
      .tap();
    const feature = screen.getByRole("option", /^feature-x\b/);
    await expect(feature).toContainText("worktree");
    await feature.tap();
    await browser.locator("[data-chat-provider-model-picker]").tap();
    await screen.getByPlaceholder("Search models...").fill("Showcase");
    await screen.getByRole("option", /^Showcase/).tap();
    await browser.keyboard.press("Escape");
    const composer = screen.getByRole("textbox");
    await composer.fill("go");
    await composer.press("Enter");

    await screen.getByRole("button", /^Thread actions for /).tap();
    await screen.getByRole("menuitem", "Delete", { exact: true }).tap();
    const dialog = screen.getByRole("alertdialog");
    await dialog.getByText("Delete thread", { exact: false }).waitFor();
    await dialog.getByRole("button", "Confirm", { exact: true }).tap();
    // A user who answers yes to the worktree question still keeps work T3 Code did not create.
    const worktreeQuestion = dialog.getByText("Delete the worktree too?", { exact: false });
    const deleted = screen.getByRole("heading", /^What should we build in/);
    await expect
      .poll(async () => (await worktreeQuestion.isVisible()) || (await deleted.isVisible()))
      .toBe(true);
    if (await worktreeQuestion.isVisible()) {
      await app.screenshot("worktree-question-for-hand-made-worktree");
      await dialog.getByRole("button", "Confirm", { exact: true }).tap();
    }
    await deleted.waitFor();
    await runPromise(Effect.sleep("2 seconds"));

    await app.screenshot("after-deleting-the-thread");
    const contents = await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs
          .exists(readme)
          .pipe(
            Effect.flatMap((exists) => (exists ? fs.readFileString(readme) : Effect.succeed(null))),
          ),
      ),
    );
    expect(contents).toBe("wip\n");
  },
);
