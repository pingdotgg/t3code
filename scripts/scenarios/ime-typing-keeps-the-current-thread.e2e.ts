import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "IME typing in the composer does not run a letter shortcut",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("ime-typing");
    const thread = await dume.thread({ project, title: "IME work", messages: ["Start"] });
    const restore = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const keybindingsPath = (yield* Path.Path).join(DUME_HOME, "userdata/keybindings.json");
        const original = (yield* fs.exists(keybindingsPath))
          ? yield* fs.readFileString(keybindingsPath)
          : null;
        const client = yield* rpcClient(DUME_HOME, app.baseUrl);
        yield* client["server.upsertKeybinding"]({ key: "k", command: "chat.new" });
        return original === null
          ? fs.remove(keybindingsPath, { force: true })
          : fs.writeFileString(keybindingsPath, original);
      }).pipe(Effect.scoped),
    );

    try {
      await dume.open(thread);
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
    } finally {
      await runPromise(restore);
    }
  },
);
