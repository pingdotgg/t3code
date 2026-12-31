/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "The right-panel shortcuts leave issues and pull requests open behind their tab menus",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const workspaceRoot = await dume.project("demo");
    const projectId = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl);
        yield* client["server.upsertKeybinding"]({ key: "alt+w", command: "rightPanel.close" });
        const item = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
        if (item._tag !== "Some" || item.value.kind !== "snapshot") throw new Error("No snapshot");
        const project = item.value.snapshot.projects.find(
          (entry) => entry.workspaceRoot === workspaceRoot,
        );
        if (!project) throw new Error("The scenario project is missing");
        return project.id;
      }).pipe(Effect.scoped),
    );

    for (const [page, route] of [
      ["issue", `/issues?selectedProjectId=${projectId}&tracker=github&scope=example/demo&key=42`],
      [
        "pull-request",
        `/pull-requests?selectedProjectId=${projectId}&repository=example/demo&number=42`,
      ],
    ] as const) {
      await dume.open(route);
      const tab = browser.locator('[data-active-tab="true"]');
      await tab.waitFor();
      await browser.evaluate(() => {
        const tab = document.querySelector('[data-active-tab="true"]');
        if (!tab) throw new Error("The right panel tab is missing");
        tab.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        );
        return null;
      });
      await screen.getByRole("menuitem", "Close", { exact: true }).waitFor();

      for (const [shortcut, command] of [
        ["Alt+w", "close"],
        ["ControlOrMeta+Alt+b", "toggle"],
      ] as const) {
        await browser.keyboard.press(shortcut);
        await app.screenshot(`${page}-tab-menu-after-${command}`);
        await expect(tab).toBeVisible();
      }
    }
  },
);
