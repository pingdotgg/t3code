/// <reference lib="dom" />
import * as NodeAssert from "node:assert/strict";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const DEFINITION = `export default T3.workflow("panel-demo", {
  version: 1, payload: Schema.Struct({}),
}, Effect.fn(function* () {
  yield* T3.title("Nightly check");
  yield* T3.subject("https://example.invalid/run-notes");
}));`;

test(
  "Widening a workflow reference leaves the run filters clickable",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    const scope = await runPromise(Scope.make());
    await using _fixture = {
      [Symbol.asyncDispose]: () => runPromise(Scope.close(scope, Exit.void)),
    };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        const file = path.join(directory, "panel-demo.ts");
        yield* Scope.addFinalizer(scope, fs.remove(file, { force: true }).pipe(Effect.orDie));
        yield* fs.writeFileString(file, DEFINITION);
        NodeAssert.ok(app.baseUrl, "The scenario requires a web server URL");
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        const { workflowsEnabled } = yield* client["server.getSettings"]({});
        const restore = client["server.updateSettings"]({ patch: { workflowsEnabled } });
        yield* Scope.addFinalizer(scope, restore.pipe(Effect.orDie));
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
      }).pipe(Scope.provide(scope)),
    );
    await runPromise(
      makeState(T3_HOME).cli(["workflow", "start", "panel-demo", "--key", "nightly"]),
    );
    await browser.setViewport({ width: 1480, height: 900 });
    await t3.open("/workflows");
    const runs = screen.getByRole("navigation", "Workflow runs");
    await runs.getByRole("button", "example.invalid", { exact: true }).tap({ timeout: 30_000 });
    await screen.getByRole("tablist", "Open beside the run").waitFor();

    await screen.getByRole("button", "All", { exact: true }).tap();
    const reference = screen.getByRole("complementary", "Beside the run");
    const divider = await browser.evaluate(() => {
      const pane = document.querySelector('aside[aria-label="Beside the run"]');
      const handle = pane
        ?.closest("[data-preview-panel-mode]")
        ?.querySelector('[role="separator"]');
      if (!handle) throw new Error("The reference panel has no divider");
      const box = handle.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    const runningPoint = () =>
      browser.evaluate(() => {
        const button = Array.from(
          document.querySelectorAll('[aria-label="Which runs"] button'),
        ).find((button) => button.textContent?.trim() === "Running");
        if (!button) throw new Error("The Running filter is missing");
        const box = button.getBoundingClientRect();
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        return { x, y, clickable: button.contains(document.elementFromPoint(x, y)) };
      });
    if (!(await runningPoint()).clickable)
      throw new Error("The filter was already covered before the drag");
    const drag = async (from: number, to: number) => {
      await browser.mouse.move(from, divider.y);
      await browser.mouse.down();
      await browser.mouse.move(to, divider.y);
      await browser.mouse.up();
    };
    // It may open at its widest, so narrow it first and then widen it as far as it goes.
    await drag(divider.x, divider.x + 200);
    await drag(divider.x + 200, divider.x - 600);

    NodeAssert.ok(((await reference.boundingBox())?.x ?? Infinity) < divider.x + 196);
    const running = await runningPoint();
    await browser.mouse.move(running.x, running.y);
    await browser.mouse.down();
    await browser.mouse.up();

    await app.screenshot("workflow-reference-widened");
    await expect(screen.getByRole("button", "Running", { exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  },
);
