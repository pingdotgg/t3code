/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Try again in Sharing & access checks a failed session again",
  WEB,
  async ({ dume, app, screen, browser }) => {
    await dume.project("demo");
    let broken = false;
    let failures = 0;
    await browser.route("**/api/auth/session", async (route) => {
      if (!broken) return route.continue();
      failures += 1;
      return route.fulfill({ status: 502, body: "Bad Gateway" });
    });
    await browser.addInitScript(() => {
      const sockets = new Set<WebSocket>();
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        sockets.add(this);
        return send.call(this, data);
      };
      Object.assign(window, {
        dropConnections: () => {
          for (const socket of sockets) socket.close();
        },
      });
    });
    await dume.open("/settings/access");
    await screen.getByText(/Every device and browser that can connect/).waitFor();
    await screen.getByRole("button", "Create link").waitFor();

    broken = true;
    await browser.evaluate(() => {
      (window as unknown as { dropConnections: () => void }).dropConnections();
      return null;
    });
    const failed = screen.getByText("Couldn't check who has access", { exact: true });
    await failed.waitFor();
    // After four failures the app's own next check is 16 seconds away.
    await expect.poll(() => failures, { timeout: 30_000 }).toBeGreaterThanOrEqual(4);
    broken = false;

    await screen.getByRole("button", "Try again", { exact: true }).tap();
    try {
      await expect(failed).toBeHidden({ timeout: 8_000 });
    } finally {
      await app.screenshot("after-try-again");
    }
  },
);
