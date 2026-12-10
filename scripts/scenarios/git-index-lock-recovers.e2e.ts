/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { runPromise, test, WEB } from "./t3.ts";

test(
  "Git status recovers after an index lock is removed without reloading",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("locked-status");
    const thread = await t3.thread({ project, title: "Locked status", messages: ["first"] });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${project}/README.md`, "An uncommitted change\n");
        yield* fs.writeFileString(`${project}/.git/index.lock`, "");
      }),
    );
    await t3.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    if (
      !(await browser.evaluate(() => document.querySelector("[data-thread-details-card]") !== null))
    ) {
      await screen.getByRole("button", "Toggle thread details panel").tap();
    }
    await expect(screen.getByRole("button", "Commit", { exact: true })).toBeDisabled();
    await app.screenshot("index-locked");
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(`${project}/.git/index.lock`)),
    );
    await expect(screen.getByRole("button", "Commit", { exact: true })).toBeEnabled();
    await app.screenshot("index-unlocked");
  },
);
