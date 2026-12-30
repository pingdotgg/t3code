/// <reference lib="dom" />
import { ThreadId } from "@dume/contracts/baseSchemas";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

type Observed = { attached: string[]; closedEvents: number };

test(
  "A panel terminal closed by another client while it loads leaves the panel",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await browser.emulateMedia({ colorScheme: "dark" });
    const cwd = await dume.project("demo");
    const thread = await dume.thread({
      project: cwd,
      title: "Loading terminal",
      messages: ["first"],
    });
    const threadId = ThreadId.make(thread.threadId);

    await browser.addInitScript(() => {
      const observed = window as unknown as Observed;
      observed.attached = [];
      observed.closedEvents = 0;
      const sockets = new WeakSet<WebSocket>();
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const attach =
          typeof data === "string"
            ? /"terminal\.attach".*?"terminalId":"([^"]+)"/.exec(data)
            : null;
        if (attach) observed.attached.push(attach[1]!);
        if (!sockets.has(this)) {
          sockets.add(this);
          this.addEventListener("message", (event) => {
            if (typeof event.data === "string" && event.data.includes('"type":"closed"')) {
              observed.closedEvents += 1;
            }
          });
        }
        return send.call(this, data);
      };
    });
    // The app loads the renderer once at startup; hold only the fetch the panel terminal makes.
    let holdRenderer = false;
    let releaseRenderer = () => {};
    const rendererHeld = new Promise<void>((resolve) => {
      releaseRenderer = resolve;
    });
    await browser.route(/ghostty-vt[^/?]*\.wasm(?!\?url)/, async (route) => {
      if (holdRenderer) await rendererHeld;
      await route.continue();
    });

    await dume.open(thread);
    const togglePanel = screen.getByRole("button", "Toggle right panel");
    await togglePanel.waitFor();
    holdRenderer = true;
    await togglePanel.tap();
    await screen.getByRole("button", /^Terminal/).tap();
    const tab = screen.getByRole("button", "Close Terminal 1", { exact: true });
    await tab.waitFor();
    await expect
      .poll(() => browser.evaluate(() => (window as unknown as Observed).attached[0] ?? ""))
      .not.toBe("");
    const terminalId = await browser.evaluate(() => (window as unknown as Observed).attached[0]!);

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        yield* client["terminal.close"]({ threadId, terminalId, deleteHistory: true });
      }).pipe(Effect.scoped),
    );
    await expect
      .poll(() => browser.evaluate(() => (window as unknown as Observed).closedEvents))
      .toBeGreaterThan(0);
    releaseRenderer();

    await app.screenshot("after-close-while-loading");
    await expect(tab).toBeHidden();
  },
);
