import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

test("Enter saves the worktree location in Settings", WEB, async ({ t3, app, browser, screen }) => {
  await t3.project("demo");
  const settingsPath = `${T3_HOME}/userdata/settings.json`;
  const original = await runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(settingsPath)),
  );
  try {
    await t3.open("/settings/worktrees");
    await screen.getByLabel("Worktree location", { exact: true }).fill("~/custom-worktrees");
    await browser.keyboard.press("Enter");
    try {
      await expect(
        screen.getByRole("button", "Reset worktree location to default", { exact: true }),
      ).toBeVisible();
    } finally {
      await app.screenshot("after-enter");
    }
  } finally {
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(settingsPath, original)),
    );
  }
});
