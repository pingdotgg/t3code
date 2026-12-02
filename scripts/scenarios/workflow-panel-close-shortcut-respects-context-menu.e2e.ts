/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const DEFINITION = `export default T3.workflow("panel-demo", {
  version: 1, payload: Schema.Struct({}),
}, Effect.fn(function* () {
  yield* T3.title("Nightly check");
}));`;

test(
  "The right-panel shortcuts leave the run open while its tab menu has focus",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "panel-demo.ts"), DEFINITION);
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* client["server.upsertKeybinding"]({ key: "alt+w", command: "rightPanel.close" });
      }).pipe(Effect.scoped),
    );
    await runPromise(
      makeState(T3_HOME).cli(["workflow", "start", "panel-demo", "--key", "nightly"]),
    );
    await t3.open("/workflows");

    const run = screen.getByRole("heading", "Nightly check");
    await run.waitFor({ timeout: 30_000 });
    await screen.getByRole("button", "Nightly check", { exact: true }).waitFor();
    await browser.evaluate(() => {
      const tab = document.querySelector('[data-active-tab="true"]');
      if (!tab) throw new Error("The workflow tab is missing");
      const box = tab.getBoundingClientRect();
      tab.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: box.x + box.width / 2,
          clientY: box.y + box.height / 2,
        }),
      );
      return null;
    });
    await screen.getByRole("menuitem", "Close", { exact: true }).waitFor();
    for (const [shortcut, screenshot] of [
      ["Alt+w", "close-shortcut-with-run-menu-open"],
      ["ControlOrMeta+Alt+b", "toggle-shortcut-with-run-menu-open"],
    ] as const) {
      await browser.keyboard.press(shortcut);
      await app.screenshot(screenshot);
      await expect(run).toBeVisible();
    }
  },
);
