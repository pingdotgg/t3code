import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Closing Usage by shortcut restores focus on Workflows",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const setWorkflowsEnabled = (workflowsEnabled: boolean) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({ patch: { workflowsEnabled } });
        }).pipe(Effect.scoped),
      );

    await t3.project("demo");
    await setWorkflowsEnabled(true);
    try {
      await t3.open("/workflows?env=offline");
      await browser.locator('[data-slot="select-trigger"][aria-label="Environment"]').click();
      await browser.keyboard.press("ArrowDown");
      await browser.locator('[role="option"]:focus').waitFor();

      await browser.keyboard.press("ControlOrMeta+u");
      const usage = screen.getByRole("dialog", "Usage");
      await usage.waitFor();
      await browser.keyboard.press("ControlOrMeta+u");
      await usage.waitFor({ state: "hidden" });

      await expect(browser.locator("main:focus, main :focus")).toHaveCount(1);
    } finally {
      await setWorkflowsEnabled(false);
    }
  },
);
