import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Create link from All environments makes the link on the picked environment",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const pairingToken = "**/api/auth/pairing-token";
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      await runPromise(makeState(T3_HOME).cli(["environment", "name", "This machine"]));
      await runPromise(makeState(SECOND_HOME).cli(["environment", "name", "Other machine"]));

      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const add = screen.getByRole("dialog");
      await add.getByPlaceholder("backend.example.com").fill(host);
      await add.getByPlaceholder("PAIRCODE").fill(token);
      await add.getByRole("button", "Add environment").tap();
      await expect(screen.getByRole("button", "More actions for Other machine")).toBeVisible({
        timeout: 60_000,
      });

      const created = Promise.withResolvers<string>();
      await browser.route(pairingToken, async (route) => {
        if (route.request.method === "POST") created.resolve(new URL(route.request.url).origin);
        await route.fallback();
      });

      await app.open("/settings/access");
      const clients = browser.locator("#all-clients");
      await clients.getByRole("button", "Create link", { exact: true }).tap();
      await screen.getByRole("menuitem", "Other machine").tap();
      const dialog = screen.getByRole("dialog", "Create pairing link", { exact: true });
      await dialog.waitFor();
      await app.screenshot("after-picking-other-machine");
      await dialog.getByRole("button", "Create link", { exact: true }).tap();
      expect(await created.promise).toBe(new URL(host).origin);
    } finally {
      await browser.unroute(pairingToken);
      await server.stop();
    }
  },
);
