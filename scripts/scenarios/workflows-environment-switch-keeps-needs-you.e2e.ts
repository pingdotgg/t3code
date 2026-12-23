/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { environmentId, rpcClient, runPromise, test, WEB } from "./t3.ts";

const setWorkflows = (home: string, origin: string, workflowsEnabled: boolean) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
      yield* client["server.updateSettings"]({ patch: { workflowsEnabled } });
      return previous;
    }).pipe(Effect.scoped),
  );

test(
  "Picking another environment on Workflows keeps Needs you selected",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    let previous: boolean | undefined;
    try {
      const { host, token } = await server.ready;
      previous = await setWorkflows(T3_HOME, origin, true);
      await setWorkflows(SECOND_HOME, host, true);

      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });

      const first = await runPromise(environmentId(origin));
      await app.open(`/workflows?env=${first}`);
      const needsYou = screen.getByRole("button", "Needs you", { exact: true });
      await needsYou.tap();
      await expect(needsYou).toHaveAttribute("aria-pressed", "true");
      await screen.getByRole("combobox", "Environment", { exact: true }).tap();
      // Both servers have the same label, so the address tells which one is picked.
      await screen.getByRole("option", "Scenario", { exact: true, selected: false }).tap();
      const second = await runPromise(environmentId(host));
      await expect
        .poll(() => browser.evaluate(() => new URLSearchParams(location.search).get("env")))
        .toBe(second);

      await app.screenshot("needs-you-after-environment-switch");
      await expect(needsYou).toHaveAttribute("aria-pressed", "true");
    } finally {
      if (previous !== undefined) await setWorkflows(T3_HOME, origin, previous);
      await server.stop();
    }
  },
);
