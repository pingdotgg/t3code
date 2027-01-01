import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

const decodeSettings = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const autoSettleSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = `${T3_HOME}/userdata/settings.json`;
  const original = yield* fs.readFileString(path);
  return {
    days: fs.readFileString(path).pipe(
      Effect.flatMap(decodeSettings),
      Effect.map((settings) => settings.sidebarAutoSettleAfterDays),
    ),
    restore: fs.writeFileString(path, original),
  };
});

test("Enabling auto-settle waits for the chosen interval", WEB, async ({ t3, app, screen }) => {
  const settings = await runPromise(autoSettleSettings);
  try {
    await t3.project("auto-settle");
    await t3.open("/settings/threads");
    const toggle = screen.getByRole("switch", "Auto-settle inactive threads");
    const days = screen.getByRole("spinbutton", "Days of inactivity before auto-settle");
    await toggle.scrollIntoView();
    await toggle.uncheck();
    await expect.poll(() => runPromise(settings.days)).toBeNull();

    await toggle.click();
    await days.fill("30");
    await app.screenshot("enable-auto-settle");
    // Even a temporary write of the default can settle existing threads.
    expect(await runPromise(settings.days)).toBeNull();
    const dialog = screen.getByRole("dialog", "Auto-settle inactive threads");
    await dialog.getByRole("button", "Cancel").click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");

    await toggle.click();
    await days.fill("30");
    await dialog.getByRole("button", "Save").click();
    await expect.poll(() => runPromise(settings.days)).toBe(30);
  } finally {
    await runPromise(settings.restore);
  }
});
