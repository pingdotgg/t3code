/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    sideChatSendReply: Promise<string>;
    sideChatReconnected: Promise<void>;
  }
}

test(
  "Sending a side chat question again after its reply was lost opens the accepted side chat",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    await t3.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await screen.getByRole("option", /Multi turn/).waitFor();
    await browser.keyboard.press("Escape");
    const parent = await t3.thread({ project, title: "Main work", messages: ["Start"] });
    await browser.addInitScript(() => {
      const sendReply = Promise.withResolvers<string>();
      const reconnected = Promise.withResolvers<void>();
      window.sideChatSendReply = sendReply.promise;
      window.sideChatReconnected = reconnected.promise;
      let firstSendSocket: WebSocket | undefined;
      let replyLost = false;
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        private sendRequestId: string | undefined;
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args);
          this.addEventListener("message", (event) => {
            if (this.sendRequestId === undefined) return;
            const reply = [JSON.parse(String(event.data))]
              .flat()
              .find(
                (frame) => frame._tag === "Exit" && String(frame.requestId) === this.sendRequestId,
              );
            if (!reply) return;
            this.sendRequestId = undefined;
            event.stopImmediatePropagation();
            replyLost = true;
            this.close();
            sendReply.resolve(reply.exit._tag);
          });
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (typeof data === "string") {
            const request = JSON.parse(data);
            if (
              !replyLost &&
              request.tag === "orchestration.dispatchCommand" &&
              request.payload?.type === "message.dispatch" &&
              request.payload?.text === "What should we check?"
            ) {
              firstSendSocket = this;
              this.sendRequestId = String(request.id);
            }
            if (
              firstSendSocket !== undefined &&
              this !== firstSendSocket &&
              request.tag === "orchestration.subscribeThread"
            ) {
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
    const reply = await browser.evaluate(() => window.sideChatSendReply);
    if (reply !== "Success")
      throw new Error("The server did not accept the first side chat message");
    await browser.evaluate(() => window.sideChatReconnected.then(() => null));

    await composer.getByText(prompt, { exact: true }).waitFor();
    await app.screenshot("unconfirmed-question-back-in-the-composer");
    await composer.press("Enter");
    const sidePane = browser.locator("[data-side-chat-pane]");
    await browser
      .locator("[data-side-chat-pane] [data-user-message-bubble]")
      .getByText("What should we check?", { exact: true })
      .waitFor();
    await expect(composer).toHaveText("");
    await sidePane.getByRole("button", "Close side chat", { exact: true }).tap();
    await sidePane.waitFor({ state: "hidden" });
    const sideChats = browser.locator("[data-thread-side-chats-panel]");
    const details = screen.getByRole("button", "Toggle thread details panel", { exact: true });
    if ((await details.getAttribute("aria-pressed")) !== "true") await details.tap();
    await sideChats.waitFor();
    await app.screenshot("one-side-chat-after-sending-again");
    await expect(sideChats.getByRole("listitem")).toHaveCount(1);
  },
);
