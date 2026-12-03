import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "An HTML preview in a new thread loads its linked workspace stylesheet",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo", {
      "report.html": `<!doctype html>
      <link rel="stylesheet" href="report.css">
      <h1>Quarterly report</h1>
      <p class="print-only">Print version</p>`,
      "report.css": ".print-only { display: none; }",
    });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByRole("button", "Files F").tap();
    await screen.getByRole("treeitem", "report.html").tap();
    const report = browser.frameLocator('iframe[title="report.html"]');
    await report.getByRole("heading", "Quarterly report").waitFor();
    const printOnly = report.getByText("Print version", { exact: true });
    try {
      await expect(printOnly).toHaveCount(1);
      await expect(printOnly).not.toBeVisible();
    } finally {
      await app.screenshot("draft-report-preview");
    }
  },
);
