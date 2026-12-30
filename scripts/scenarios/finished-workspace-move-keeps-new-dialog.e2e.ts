/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "Finishing a workspace move leaves another thread's move dialog open",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const source = await dume.project("Source");
    await dume.project("Destination");
    await dume.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /Multi turn/).waitFor();
    await browser.keyboard.press("Escape");
    const next = await dume.thread({
      project: source,
      title: "Next work",
      messages: ["Next prompt"],
    });
    await dume.thread({ project: source, title: "First work", messages: ["First prompt"] });
    await browser.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        private moveRequestId: string | undefined;
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args);
          this.addEventListener("message", (event) => {
            if (this.moveRequestId === undefined || typeof event.data !== "string") return;
            const reply = [JSON.parse(event.data)]
              .flat()
              .find(
                (frame) => frame._tag === "Exit" && String(frame.requestId) === this.moveRequestId,
              );
            if (!reply) return;
            this.moveRequestId = undefined;
            event.stopImmediatePropagation();
            document.documentElement.dataset.workspaceMoveReply = reply.exit._tag;
            document.addEventListener(
              "release-workspace-move",
              () => this.dispatchEvent(new MessageEvent("message", { data: event.data })),
              { once: true },
            );
          });
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (typeof data === "string") {
            const request = [JSON.parse(data)]
              .flat()
              .find((frame) => frame.tag === "threads.moveWorkspace");
            if (request) this.moveRequestId = String(request.id);
          }
          super.send(data);
        }
      };
    });

    await dume.open(next);
    await screen.getByRole("button", "First work", { exact: false }).first().tap();
    const dialog = screen.getByRole("dialog", "Move thread to project");
    const openMoveDialog = async (thread: string) => {
      await screen.getByRole("button", `Thread actions for ${thread}`).tap();
      await screen.getByRole("menuitem", "Move to project…").tap();
      await dialog.waitFor();
    };
    await openMoveDialog("First work");
    await dialog.getByText("Destination", { exact: true }).tap();
    await dialog.getByRole("button", "Move thread").tap();
    await browser.locator('html[data-workspace-move-reply="Success"]').waitFor();

    await browser.evaluate(() => {
      history.back();
      return null;
    });
    await dialog.waitFor({ state: "hidden" });
    await openMoveDialog("Next work");
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("release-workspace-move"));
      return null;
    });
    await screen.getByText("Thread workspace updated", { exact: true }).waitFor();

    await app.screenshot("second-move-dialog-after-first-move-finishes");
    expect(await browser.locator('[data-slot="dialog-popup"][data-open]').isVisible()).toBe(true);
  },
);
