import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Finishing a pairing link leaves a reopened Create link dialog open",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    const pairingToken = "**/api/auth/pairing-token";
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await browser.route(pairingToken, async (route) => {
      if (route.request.method !== "POST") return route.fallback();
      requested.resolve();
      await release.promise;
      await route.continue();
    });

    await dume.open("/settings/access");
    const clients = browser.locator("#all-clients");
    const open = clients.getByRole("button", "Create link", { exact: true });
    const dialog = screen.getByRole("dialog", "Create pairing link", { exact: true });
    // A closing popup keeps its role until its exit animation ends; only an open one has data-open.
    const openDialog = browser
      .locator('[data-slot="dialog-popup"][data-open]')
      .getByRole("heading", "Create pairing link", { exact: true });
    const label = "Waiting tablet";
    try {
      await open.tap();
      await dialog.getByPlaceholder("e.g. Living room iPad").fill(label);
      await dialog.getByRole("button", "Create link", { exact: true }).tap();
      await requested.promise;
      await browser.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await open.tap();
      await openDialog.waitFor();

      release.resolve();
      await clients.getByText(label, { exact: true }).waitFor();
      await app.screenshot("after-first-link-finishes");
      await expect(openDialog).toBeVisible();
    } finally {
      release.resolve();
      await browser.unroute(pairingToken);
    }
  },
);
