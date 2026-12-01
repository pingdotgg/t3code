/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "The right-panel shortcuts leave issues and pull requests open behind their tab menus",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["server.upsertKeybinding"]({ key: "alt+w", command: "rightPanel.close" });
      }).pipe(Effect.scoped),
    );

    for (const [page, route] of [
      ["issue", "/issues?selectedProjectId=demo&tracker=github&scope=example/demo&key=42"],
      ["pull-request", "/pull-requests?selectedProjectId=demo&repository=example/demo&number=42"],
    ] as const) {
      await t3.open(route);
      const tab = browser.locator('[data-active-tab="true"]');
      await tab.waitFor();
      await browser.evaluate(() => {
        const tab = document.querySelector('[data-active-tab="true"]');
        if (!tab) throw new Error("The right panel tab is missing");
        tab.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        );
        return null;
      });
      await screen.getByRole("menuitem", "Close", { exact: true }).waitFor();

      for (const [shortcut, command] of [
        ["Alt+w", "close"],
        ["ControlOrMeta+Alt+b", "toggle"],
      ] as const) {
        await browser.keyboard.press(shortcut);
        await app.screenshot(`${page}-tab-menu-after-${command}`);
        await expect(tab).toBeVisible();
      }
    }
  },
);
