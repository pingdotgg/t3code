import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "Custom thread and history shortcuts keep working from the composer",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("shortcut-work");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            const providers =
              event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : [];
            return providers.some(
              (provider) =>
                provider.instanceId === "devReplay" &&
                provider.models?.some((model) => model.slug === "multi-turn"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );
    await dume.thread({ project, title: "Third work", messages: ["Third task"] });
    await dume.thread({ project, title: "Second work", messages: ["Second task"] });
    const first = await dume.thread({ project, title: "First work", messages: ["First task"] });
    const restore = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const keybindingsPath = (yield* Path.Path).join(DUME_HOME, "userdata/keybindings.json");
        const original = (yield* fs.exists(keybindingsPath))
          ? yield* fs.readFileString(keybindingsPath)
          : null;
        const client = yield* rpcClient(DUME_HOME, app.baseUrl);
        yield* client["server.upsertKeybinding"]({ key: "ctrl+e", command: "thread.next" });
        yield* client["server.upsertKeybinding"]({ key: "ctrl+q", command: "thread.previous" });
        yield* client["server.upsertKeybinding"]({
          key: "ctrl+a",
          command: "navigation.back",
          when: "!terminalFocus",
        });
        yield* client["server.upsertKeybinding"]({
          key: "ctrl+d",
          command: "navigation.forward",
          when: "!terminalFocus",
        });
        return original === null
          ? fs.remove(keybindingsPath, { force: true })
          : fs.writeFileString(keybindingsPath, original);
      }).pipe(Effect.scoped),
    );

    try {
      await browser.setViewport({ width: 1440, height: 900 });
      await dume.open(first);
      const composer = screen.getByTestId("composer-editor");
      await composer.tap();
      await composer.press("Control+e");
      await app.screenshot("thread-shortcut-with-composer-focused");
      await expect(screen.getByRole("button", "Thread actions for Second work")).toBeVisible();

      await composer.tap();
      await composer.press("Control+e");
      await expect(screen.getByRole("button", "Thread actions for Third work")).toBeVisible();
      await composer.tap();
      await composer.press("Control+q");
      await expect(screen.getByRole("button", "Thread actions for Second work")).toBeVisible();

      await composer.tap();
      await composer.press("Control+a");
      await expect(screen.getByRole("button", "Thread actions for Third work")).toBeVisible();
      await composer.tap();
      await composer.press("Control+d");
      await app.screenshot("history-shortcuts-with-composer-focused");
      await expect(screen.getByRole("button", "Thread actions for Second work")).toBeVisible();
    } finally {
      await runPromise(restore);
    }
  },
);
