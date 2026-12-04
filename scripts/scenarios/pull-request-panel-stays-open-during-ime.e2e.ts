/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "IME typing in Pull Requests leaves the details panel open",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const workspaceRoot = await t3.project("demo");
    const [projectId, restore] = await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const keybindingsPath = (yield* Path.Path).join(T3_HOME, "userdata/keybindings.json");
        const original = (yield* fs.exists(keybindingsPath))
          ? yield* fs.readFileString(keybindingsPath)
          : null;
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["server.upsertKeybinding"]({ key: "k", command: "rightPanel.close" });
        const item = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
        if (item._tag !== "Some" || item.value.kind !== "snapshot") throw new Error("No snapshot");
        const project = item.value.snapshot.projects.find(
          (entry) => entry.workspaceRoot === workspaceRoot,
        );
        if (!project) throw new Error("The scenario project is missing");
        const restore =
          original === null
            ? fs.remove(keybindingsPath, { force: true })
            : fs.writeFileString(keybindingsPath, original);
        return [project.id, restore] as const;
      }).pipe(Effect.scoped),
    );

    try {
      await t3.open(
        `/pull-requests?selectedProjectId=${projectId}&repository=example/demo&number=42`,
      );
      const tab = browser.locator('[data-active-tab="true"]');
      await tab.waitFor();
      await screen.getByRole("searchbox", "Search pull requests").tap();

      await browser.evaluate(() => {
        // Chromium on Linux reports the physical key while the IME is composing.
        document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Process",
            code: "KeyK",
            keyCode: 229,
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        return null;
      });

      await app.screenshot("pull-request-panel-after-composing-key");
      await expect(tab).toBeVisible();
    } finally {
      await runPromise(restore);
    }
  },
);
