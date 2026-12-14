import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Reopen Closed Tab restores a closed workflow run",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Planning", messages: ["Plan the report"] });
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(`${T3_HOME}/workflows/closed-tab-report.ts`, { force: true });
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
          path.join(directory, "closed-tab-report.ts"),
          `export default T3.workflow("closed-tab-report", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () {
            yield* T3.title("Quarterly report");
            yield* T3.step("Read totals", { returns: Schema.String }, Effect.succeed("Ready"));
            yield* T3.ask("review", { title: "Approve report?", choices: ["Approve", "Hold"] });
          }));`,
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli(["workflow", "start", "closed-tab-report", "--key", "one"]);
      }).pipe(Effect.scoped),
    );

    await t3.open(thread);
    const message = screen.getByText("Plan the report", { exact: true });
    await message.waitFor();
    await screen.getByRole("button", "Workspace: Threads").tap();
    await screen.getByRole("menuitem", "Workflows").tap();
    const run = screen.getByRole("heading", "Approve report?", { exact: true });
    await run.waitFor();
    await screen.getByRole("button", /^Read totals/).tap();
    await expect(screen.getByRole("region", "Record details")).toBeVisible();
    await app.screenshot("workflow-record");
    await screen.getByRole("button", "Close details").tap();
    await screen.getByRole("button", "Definitions", { exact: true }).tap();
    await screen.getByRole("button", "Back to runs").tap();
    await expect(run).toBeVisible();

    await browser.keyboard.press("Control+Alt+b");
    await run.waitFor({ state: "hidden" });
    await screen.getByRole("button", "Toggle right panel").tap();
    await expect(run).toBeVisible();
    await browser.keyboard.press("ControlOrMeta+W");
    await run.waitFor({ state: "hidden" });
    await browser.keyboard.press("ControlOrMeta+Shift+T");
    await expect(run).toBeVisible();
    await app.screenshot("reopened-after-close-shortcut");

    await screen.getByRole("button", "Workspace: Workflows").tap();
    await screen.getByRole("menuitem", "Threads").tap();
    await expect(message).toBeVisible();
    const palette = screen.getByRole("dialog", "Command palette");
    await browser.keyboard.press("Control+k");
    await palette.getByRole("combobox").fill("> Open workflows");
    await palette.getByRole("option", /Open workflows/).tap();
    await expect(run).toBeVisible();
  },
);
