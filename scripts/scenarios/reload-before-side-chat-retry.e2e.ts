/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    reloadSideChatForkReply: Promise<string>;
    reloadSideChatReconnected: Promise<void>;
  }
}

test(
  "Reloading before retrying a side chat does not leave an extra empty side chat",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    await t3.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /Multi turn/).waitFor();
    await browser.keyboard.press("Escape");
    const parent = await t3.thread({ project, title: "Main work", messages: ["Start"] });
    await browser.addInitScript(() => {
      if (sessionStorage.getItem("side-chat-fork-fault-finished")) return;
      const forkReply = Promise.withResolvers<string>();
      const reconnected = Promise.withResolvers<void>();
      window.reloadSideChatForkReply = forkReply.promise;
      window.reloadSideChatReconnected = reconnected.promise;
      let lostReplies = 0;
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        private forkRequestId: string | undefined;
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args);
          this.addEventListener("message", (event) => {
            if (this.forkRequestId === undefined) return;
            const reply = [JSON.parse(String(event.data))]
              .flat()
              .find(
                (frame) => frame._tag === "Exit" && String(frame.requestId) === this.forkRequestId,
              );
            if (!reply) return;
            this.forkRequestId = undefined;
            event.stopImmediatePropagation();
            this.close();
            lostReplies += 1;
            if (lostReplies === 3) {
              sessionStorage.setItem("side-chat-fork-fault-finished", "true");
              forkReply.resolve(reply.exit._tag);
            }
          });
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (typeof data === "string") {
            const request = JSON.parse(data);
            if (
              lostReplies < 3 &&
              request.tag === "orchestration.dispatchCommand" &&
              request.payload?.type === "thread.fork" &&
              request.payload?.sideChat === true
            ) {
              this.forkRequestId = String(request.id);
            }
            if (lostReplies === 3 && request.tag === "orchestration.subscribeThread") {
              this.addEventListener("message", () => reconnected.resolve(), { once: true });
            }
          }
          super.send(data);
        }
      };
    });

    await t3.open(parent);
    await screen.getByText("first fixture turn complete", { exact: false }).waitFor();
    const composer = screen.getByRole("textbox", "Message Main work");
    const prompt = "/side What should we check?";
    await composer.fill(prompt);
    await composer.press("Enter");
    const reply = await browser.evaluate(() => window.reloadSideChatForkReply);
    if (reply !== "Success") throw new Error("The server did not create the first side chat");
    await browser.evaluate(() => window.reloadSideChatReconnected.then(() => null));

    const sidePane = browser.locator("[data-side-chat-pane]");
    const restored = await browser.evaluate(async (prompt) => {
      const readOutcome = () => {
        if (document.querySelector("[data-side-chat-pane]")) return false;
        if (document.querySelector('[data-testid="composer-editor"]')?.textContent === prompt) {
          return true;
        }
      };
      const outcome = readOutcome();
      if (outcome !== undefined) return outcome;
      return new Promise<boolean>((resolve) => {
        const observer = new MutationObserver(() => {
          const outcome = readOutcome();
          if (outcome === undefined) return;
          observer.disconnect();
          resolve(outcome);
        });
        observer.observe(document.body, { childList: true, characterData: true, subtree: true });
      });
    }, prompt);
    if (!restored) throw new Error("The unconfirmed prompt did not return to the composer");
    await t3.open(parent);
    await composer.fill(prompt);
    await composer.press("Enter");
    await browser
      .locator('[data-side-chat-pane] [data-message-role="user"]')
      .getByText("What should we check?", { exact: true })
      .waitFor();
    await sidePane.getByRole("button", "Close side chat", { exact: true }).tap();
    await sidePane.waitFor({ state: "hidden" });

    await t3.open(parent);
    await screen.getByRole("button", "Thread actions for Main work").waitFor();
    const sideChats = browser.locator("[data-thread-side-chats-panel]");
    const details = screen.getByRole("button", "Toggle thread details panel", { exact: true });
    if ((await details.getAttribute("aria-pressed")) !== "true") await details.tap();
    await sideChats.waitFor();
    await app.screenshot("side-chats-after-reloading-and-retrying");
    await expect(sideChats.getByRole("listitem")).toHaveCount(1);
  },
);
