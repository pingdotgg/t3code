import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Closing a workflow run from the keyboard returns focus to the panel toggle",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(
          path.join(directory, "keyboard-report.ts"),
          `export default T3.workflow("keyboard-report", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () { yield* T3.subject("https://example.com/report"); yield* T3.title("Nightly report"); }));`,
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli(["workflow", "start", "keyboard-report", "--key", "one"]);
      }).pipe(Effect.scoped),
    );

    await t3.open("/workflows");
    const tab = screen.getByRole("button", "Nightly report", { exact: true });
    await tab.tap();
    await browser.keyboard.press("ControlOrMeta+W");
    await tab.waitFor({ state: "hidden" });
    await app.screenshot("after-closing-from-the-keyboard");

    const toggle = screen.getByRole("button", "Toggle right panel");
    await expect(toggle).toBeFocused();

    await toggle.tap();
    await screen.getByRole("button", "Definitions", { exact: true }).focus();
    await browser.keyboard.press("F6");
    await expect(tab).toBeFocused();
    await browser.keyboard.press("ControlOrMeta+W");
    await expect(toggle).toBeFocused();

    const runs = screen.getByRole("navigation", "Workflow runs");
    const row = runs.getByRole("button", /Nightly report/);
    await row.focus();
    await browser.keyboard.press("Enter");
    await tab.waitFor();
    await tab.focus();
    await browser.keyboard.press("ControlOrMeta+W");
    await expect(row).toBeFocused();

    await row.tap();
    await tab.waitFor();
    const subject = runs.getByRole("button", "example.com", { exact: true });
    const closePane = screen.getByRole("button", "Close the pane");
    for (const [shortcut, target] of [
      ["Enter", subject],
      ["ControlOrMeta+W", toggle],
    ] as const) {
      await subject.tap();
      await closePane.focus();
      await browser.keyboard.press(shortcut);
      await closePane.waitFor({ state: "hidden" });
      await expect(target).toBeFocused();
    }

    await browser.setViewport({ width: 650, height: 800 });
    await toggle.tap();
    await tab.focus();
    await browser.keyboard.press("ControlOrMeta+W");
    await tab.waitFor({ state: "hidden" });
    await app.screenshot("after-closing-in-narrow-layout");
    await expect(toggle).toBeFocused();
    await browser.keyboard.press("Tab");
  },
);
