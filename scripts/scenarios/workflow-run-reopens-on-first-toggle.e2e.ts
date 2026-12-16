import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T2_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t2.ts";

const DEFINITION = `export default T2.workflow("report", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    yield* T2.title("Weekly report");
  }));
`;

test(
  "A narrow window reopens the last workflow run on the first toggle",
  WEB,
  async ({ t2, app, browser, screen }) => {
    const definition = await runPromise(
      Effect.map(Path.Path, (path) => path.join(T2_HOME, "workflows/report.ts")),
    );
    const workflowsOn = (on: boolean) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T2_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({ patch: { workflowsEnabled: on } });
        }).pipe(Effect.scoped),
      );
    try {
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.dirname(definition), { recursive: true });
          yield* fs.writeFileString(definition, DEFINITION);
        }),
      );
      await t2.project("demo");
      await workflowsOn(true);
      await runPromise(makeState(T2_HOME).cli(["workflow", "start", "report", "--key", "one"]));

      await browser.setViewport({ width: 640, height: 800 });
      await t2.open("/workflows");
      const run = screen.getByRole("button", /Weekly report/);
      await run.tap();
      await screen.getByRole("button", "Back to the list of runs").tap();
      await run.waitFor();
      await screen.getByRole("button", "Toggle right panel").tap();
      await app.screenshot("after-first-toggle");

      await expect(screen.getByRole("heading", "Weekly report", { exact: true })).toBeVisible();
    } finally {
      await workflowsOn(false);
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(definition, { force: true })),
      );
    }
  },
);
