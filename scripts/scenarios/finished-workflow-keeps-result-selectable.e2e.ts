import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const DEFINITION = `export default T3.workflow("publish", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    yield* T3.step("Read draft", { returns: Schema.String }, Effect.succeed("Draft checked"));
    return { summary: "Ready to publish" };
  }));
`;

test(
  "A finished workflow still offers its result after viewing a step",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${T3_HOME}/workflows`, { recursive: true });
        yield* fs.writeFileString(`${T3_HOME}/workflows/publish.ts`, DEFINITION);
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
      }).pipe(Effect.scoped),
    );
    const started = await runPromise(
      makeState(T3_HOME).cli(["workflow", "start", "publish", "--key", "one", "--json"]),
    );
    const { run } = JSON.parse(started.stdout);
    await t3.open(`/workflows?run=${run.runId}`);

    const panel = screen.getByRole("region", "What happened");
    const result = panel.getByText("Ready to publish", { exact: true });
    await result.waitFor({ timeout: 30_000 });
    await screen.getByRole("button", /Read draft/).tap();
    await expect(panel.getByText("Draft checked", { exact: true })).toBeVisible();
    await expect(result).not.toBeVisible();
    const finish = screen.getByRole("button", "Finished", { exact: false });
    try {
      await expect(finish).toBeVisible();
      await finish.tap();
    } finally {
      await app.screenshot("return-to-workflow-result");
    }
    await expect(result).toBeVisible();
  },
);
