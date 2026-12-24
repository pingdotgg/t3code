import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

const decodeThread = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

test(
  "Deleting a thread names the worktree's uncommitted changes before removing it",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("demo");
    const title = "Dirty worktree thread";
    const git = async (cwd: string, ...args: string[]) =>
      (await runPromise(run("git", args, { cwd }))).stdout.trim();
    // Until its first ACP probe finishes, the replay provider advertises only a placeholder model.
    const started = await runPromise(
      makeState(T3_HOME)
        .cli([
          "thread",
          "start",
          project,
          "Start",
          "--title",
          title,
          "--worktree",
          "main",
          "--provider",
          "devReplay",
          "--model",
          "showcase",
          "--wait",
          "--json",
        ])
        .pipe(
          Effect.retry({
            schedule: Schedule.spaced("250 millis"),
            times: 40,
            while: (error) => error.message.includes("is not advertised by provider devReplay"),
          }),
        ),
    );
    const worktree = (await git(project, "worktree", "list", "--porcelain"))
      .split("\n")
      .filter((line) => line.startsWith("worktree "))[1]
      ?.slice("worktree ".length);
    if (!worktree) throw new Error("The thread has no linked worktree");

    // One edited tracked file and one new file, neither committed.
    const tracked = (await git(worktree, "ls-files")).split("\n")[0];
    if (!tracked) throw new Error("The demo project has no tracked file");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${worktree}/${tracked}`, "uncommitted edit\n");
        yield* fs.writeFileString(`${worktree}/notes.md`, "uncommitted notes\n");
      }),
    );

    await t3.open(decodeThread(started.stdout));
    await screen.getByRole("button", `Thread actions for ${title}`).tap();
    await screen.getByRole("menuitem", "Delete", { exact: true }).tap();
    const dialog = screen.getByRole("alertdialog");
    await dialog.getByText(`Delete thread "${title}"?`, { exact: false }).waitFor();
    await dialog.getByRole("button", "Confirm", { exact: true }).tap();
    await dialog.getByText("Delete the worktree too?", { exact: false }).waitFor();
    // Capture the settled question, not the first dialog's exit or this one's entrance.
    await browser.evaluate(() => {
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
      }
      return null;
    });
    await app.screenshot("worktree-delete-question");

    const warning = dialog.getByText("It has uncommitted changes in 2 files. They will be lost:", {
      exact: false,
    });
    expect(await warning.isVisible()).toBe(true);
    expect(await dialog.getByText("notes.md", { exact: false }).isVisible()).toBe(true);

    // Declining keeps the worktree and its edits.
    await dialog.getByRole("button", "Cancel", { exact: true }).tap();
    const kept = await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(`${worktree}/notes.md`)),
    );
    expect(kept).toBe(true);
  },
);
