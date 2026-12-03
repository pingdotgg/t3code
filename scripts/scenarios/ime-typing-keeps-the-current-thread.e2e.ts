import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "IME typing in the composer does not run a letter shortcut",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("ime-typing");
    const thread = await t3.thread({ project, title: "IME work", messages: ["Start"] });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["server.upsertKeybinding"]({ key: "k", command: "chat.new" });
      }).pipe(Effect.scoped),
    );

    await t3.open(thread);
    const composer = screen.getByTestId("composer-editor");
    await composer.fill("draft");
    await composer.tap();
    const threadPath = new URL(await browser.url()).pathname;

    // An IME's composing keydown, as Chromium on Linux (ibus) sends it for a K press.
    const prevented = await browser.evaluate(() => {
      const event = new KeyboardEvent("keydown", {
        key: "Process",
        code: "KeyK",
        keyCode: 229,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      (document.activeElement ?? document.body).dispatchEvent(event);
      return event.defaultPrevented;
    });
    await composer.press("End");

    await app.screenshot("after-composing-k");
    expect(prevented).toBe(false);
    expect(new URL(await browser.url()).pathname).toBe(threadPath);
    await expect(composer).toHaveText("draft");
    await expect(composer).toBeFocused();
  },
);
