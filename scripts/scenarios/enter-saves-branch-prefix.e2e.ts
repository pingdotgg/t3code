import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

const readSettings = () =>
  runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.readFileString(`${T3_HOME}/userdata/settings.json`);
    }).pipe(Effect.orElseSucceed(() => "")),
  );

test(
  "Enter saves the branch prefix without leaving the field",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("branch-prefix");
    await t3.open("/settings/worktrees");

    const prefix = screen.getByRole("textbox", "Branch prefix");
    await prefix.fill("feat/");
    await browser.keyboard.press("Enter");

    await expect
      .poll(async () => (await readSettings()).includes('"branchNamePrefix": "feat/"'))
      .toBe(true);
    await app.screenshot("after-enter");
    await t3.open("/settings/general");
    await t3.open("/settings/worktrees");
    await expect(screen.getByRole("textbox", "Branch prefix")).toHaveValue("feat/");
  },
);
