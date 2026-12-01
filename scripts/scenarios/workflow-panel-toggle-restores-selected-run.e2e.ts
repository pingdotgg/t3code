import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const DEFINITION = `export default T3.workflow("panel-demo", {
  version: 1,
  payload: Schema.Struct({ title: Schema.String, wait: Schema.Boolean }),
}, Effect.fn(function* (input) {
  yield* T3.title(input.title);
  if (input.wait) yield* T3.wait("finish", { returns: Schema.String });
}));`;

test(
  "Toggling the workflow panel restores the run you were reading",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    const scope = await runPromise(Scope.make());
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => runPromise(Scope.close(scope, Exit.void)));
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        cleanup.defer(() => runPromise(fs.remove(`${directory}/panel-demo.ts`, { force: true })));
        yield* fs.writeFileString(path.join(directory, "panel-demo.ts"), DEFINITION);
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        const { workflowsEnabled } = yield* client["server.getSettings"]({});
        const restore = client["server.updateSettings"]({ patch: { workflowsEnabled } });
        cleanup.defer(() => runPromise(restore.pipe(Effect.asVoid)));
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
      }).pipe(Scope.provide(scope)),
    );
    const { cli } = makeState(T3_HOME);
    for (const [title, wait] of [
      ["Background sync", true],
      ["Release check", false],
    ] as const) {
      const { stdout } = await runPromise(
        cli([
          "workflow",
          "start",
          "panel-demo",
          "--key",
          title,
          "--input",
          JSON.stringify({ title, wait }),
        ]),
      );
      const [runId] = stdout.split("  ", 1);
      if (wait && runId)
        cleanup.defer(() => runPromise(cli(["workflow", "cancel", runId]).pipe(Effect.asVoid)));
    }
    await browser.setViewport({ width: 1440, height: 900 });
    await t3.open("/workflows");

    const background = screen.getByRole("heading", "Background sync");
    await background.waitFor({ timeout: 30_000 });
    await screen.getByRole("button", "All", { exact: true }).tap();
    const runs = screen.getByRole("navigation", "Workflow runs");
    await runs.getByRole("button", /Release check/).tap();
    const release = screen.getByRole("heading", "Release check");
    await release.waitFor();

    const toggle = screen.getByRole("button", "Toggle right panel");
    await toggle.tap();
    await release.waitFor({ state: "hidden" });
    await browser.waitForURL(/\/workflows(?:\?env=[^&#]+)?$/);
    await toggle.tap();

    await app.screenshot("workflow-panel-reopened");
    await expect(screen.getByRole("article", /^(Background sync|Release check)$/)).toHaveAttribute(
      "aria-label",
      "Release check",
    );
    await screen.getByRole("button", "Close Release check", { exact: true }).tap();
    await browser.waitForURL(/\/workflows(?:\?env=[^&#]+)?$/);
    await toggle.tap();
    await expect(release).toBeVisible();

    await t3.open("/workflows?run=missing-run");
    await expect(screen.getByText("This run is not here", { exact: true })).toBeVisible();
    await screen.getByRole("button", "Close Workflow run", { exact: true }).tap();
    await browser.waitForURL(/\/workflows(?:\?env=[^&#]+)?$/);
    await toggle.tap();
    await expect(background).toBeVisible();
  },
);
