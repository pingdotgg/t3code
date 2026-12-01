/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Workflow panel controls only close a visible run tab",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(`${T3_HOME}/workflows/workflow-panel-toggle.ts`, { force: true });
            if (previous === undefined) return;
            const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
            yield* client["server.updateSettings"]({ patch: { workflowsEnabled: previous } });
          }).pipe(Effect.scoped),
        ),
    };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(
          path.join(directory, "workflow-panel-toggle.ts"),
          `export default T3.workflow("workflow-panel-toggle", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () { yield* T3.title("Quarterly report"); }));`,
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli([
          "workflow",
          "start",
          "workflow-panel-toggle",
          "--key",
          "one",
        ]);
      }).pipe(Effect.scoped),
    );

    await t3.open("/workflows");
    const run = screen.getByRole("heading", "Quarterly report", { exact: true });
    await run.waitFor();
    await browser.setViewport({ width: 700, height: 800 });
    await run.waitFor({ state: "hidden" });
    const closeHandled = await browser.evaluate(() => {
      const mac = navigator.platform.includes("Mac");
      return !document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "w",
          ctrlKey: !mac,
          metaKey: mac,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    if (closeHandled) throw new Error("The Close shortcut handled a hidden run tab.");

    await browser.setViewport({ width: 1280, height: 800 });
    await run.waitFor();
    await browser.keyboard.press("ControlOrMeta+Alt+B");
    await run.waitFor({ state: "hidden" });
    await browser.keyboard.press("ControlOrMeta+Shift+T");
    await expect(run).toBeVisible();

    await screen.getByRole("button", /Toggle right panel/).tap();
    await run.waitFor({ state: "hidden" });
    await browser.keyboard.press("ControlOrMeta+Shift+T");
    await expect(run).toBeVisible();
    await app.screenshot("reopened-after-header-toggle");
  },
);
