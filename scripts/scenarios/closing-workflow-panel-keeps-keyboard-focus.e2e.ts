import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Closing a workflow run from the keyboard returns focus to the panel toggle",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(
          path.join(directory, "keyboard-report.ts"),
          `export default T3.workflow("keyboard-report", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () { yield* T3.title("Nightly report"); }));`,
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli(["workflow", "start", "keyboard-report", "--key", "one"]);
      }).pipe(Effect.scoped),
    );

    await t3.open("/workflows");
    const tab = screen.getByRole("button", "Nightly report", { exact: true });
    await tab.tap();
    await browser.keyboard.press("ControlOrMeta+W");
    await tab.waitFor({ state: "hidden" });
    await app.screenshot("after-closing-from-the-keyboard");

    await expect(screen.getByRole("button", "Toggle right panel")).toBeFocused();
  },
);
