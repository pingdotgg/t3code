/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A thread opened from search remains recent after reconnecting",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    await t3.open();
    await screen.getByTestId("composer-editor").waitFor();
    const target = await t3.thread({
      project,
      title: "Older notes",
      messages: ["Open these notes"],
    });
    await t3.thread({ project, title: "Newer notes", messages: ["I edited this later"] });
    const current = await t3.thread({ project, title: "Current work", messages: ["Keep working"] });
    await browser.addInitScript((threadId) => {
      let disconnected = false;
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (!disconnected && typeof data === "string") {
          const isOpen = [JSON.parse(data)]
            .flat()
            .some(
              (request) =>
                request?._tag === "Request" &&
                request.tag === "orchestration.dispatchCommand" &&
                request.payload?.type === "thread.visit" &&
                request.payload.threadId === threadId &&
                request.payload.opened === true,
            );
          if (isOpen) {
            disconnected = true;
            document.documentElement.dataset.searchVisit = "disconnected";
            this.close();
            return;
          }
        }
        return send.call(this, data);
      };
    }, target.threadId);

    await t3.open(current);
    await screen.getByText("Keep working", { exact: true }).waitFor();
    await browser.keyboard.press("Control+k");
    const palette = screen.getByRole("dialog", "Command palette");
    await palette.getByRole("combobox").fill("Older notes");
    await palette.getByRole("option", /Older notes/).tap();
    await browser.locator("html[data-search-visit=disconnected]").waitFor({ state: "attached" });
    await screen.getByText("Open these notes", { exact: true }).waitFor();

    const origin = app.baseUrl ?? "";
    // The server records the pick, so reloading cannot drop a pending resend.
    // Without the fix it never does, and the ordering below fails instead.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, origin);
        yield* client["orchestration.subscribeShell"]({}).pipe(
          Stream.filter((event) =>
            event.kind === "snapshot"
              ? event.snapshot.threads.some(
                  (thread) => thread.id === target.threadId && thread.opens != null,
                )
              : event.kind === "thread.updated" &&
                event.thread.id === target.threadId &&
                event.thread.opens != null,
          ),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeoutOption("25 seconds")),
    );

    // Reload on the original thread so the recent list comes from server history.
    await t3.open(current);
    await screen.getByText("Keep working", { exact: true }).waitFor();
    await browser.keyboard.press("Control+k");
    await browser.keyboard.press("End");
    const recent = palette.getByRole("option", /(?:Older|Newer) notes/);
    await recent.first().waitFor();
    await app.screenshot("recent-threads-after-reconnecting");
    await expect(recent.first()).toContainText("Older notes");
  },
);
