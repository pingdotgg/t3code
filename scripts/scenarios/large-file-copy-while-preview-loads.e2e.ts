/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const csv = [
  "Event,Status",
  ...Array.from({ length: 6500 }, (_, index) => `Event ${index + 1},${"x".repeat(180)}`),
].join("\n");

test(
  "Copy contents gives feedback while the full file is loading",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo", { "events.csv": csv });
    await browser.addInitScript(() => {
      const release = Promise.withResolvers<void>();
      document.addEventListener("release-file-url", () => release.resolve(), { once: true });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (
          typeof data === "string" &&
          [JSON.parse(data)]
            .flat()
            .some(
              (request) =>
                request?.tag === "assets.createUrl" &&
                request.payload?.resource?._tag === "draft-workspace-file" &&
                request.payload.resource.path?.endsWith("/events.csv"),
            )
        ) {
          document.documentElement.dataset.heldFileUrl = "true";
          void release.promise.then(() => send.call(this, data));
        } else {
          send.call(this, data);
        }
      };
    });

    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByRole("button", "Files F").tap();
    await screen.getByRole("treeitem", "events.csv").tap();
    await browser.locator('html[data-held-file-url="true"]').waitFor();
    await screen.getByRole("status", "Loading file").waitFor();
    const canCopy = await browser
      .locator('button[aria-label="Copy contents"]:enabled:not([aria-disabled="true"])')
      .count();
    let outcome = "Copy gives no feedback";
    try {
      if (canCopy) await screen.getByRole("button", "Copy contents", { exact: true }).tap();
      await app.screenshot("copy-contents-while-file-is-loading");
      if (canCopy) {
        const feedback = await screen
          .getByText("The file is still loading. Try again in a moment.", { exact: true })
          .count();
        outcome = feedback ? "Copy explains its status" : "Copy gives no feedback";
      }
    } finally {
      await browser.evaluate(() => {
        document.dispatchEvent(new Event("release-file-url"));
        return null;
      });
    }
    await screen.getByText(/6,500 rows · 2 columns ·/).waitFor();
    expect(outcome).not.toBe("Copy gives no feedback");
  },
);
