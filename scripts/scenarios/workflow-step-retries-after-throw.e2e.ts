import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

// The first two tries throw, and the step asks for two retries.
const DEFINITION = `export default T3.workflow("flaky-step", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    const tries = { count: 0 };
    yield* T3.step("Flaky call", { returns: Schema.Void, retry: { times: 2 } }, Effect.sync(() => {
      if (++tries.count < 3) {
        throw new Error("the service is not ready");
      }
    }));
    yield* T3.title("Flaky call finished");
  }));
`;

test(
  "A workflow step that throws is retried before its run pauses",
  WEB,
  async ({ t3, app, screen }) => {
    const definition = await runPromise(
      Effect.map(Path.Path, (path) => path.join(T3_HOME, "workflows/flaky-step.ts")),
    );
    const workflowsOn = (on: boolean) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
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
      await t3.project("demo");
      await workflowsOn(true);
      const started = await runPromise(
        makeState(T3_HOME).cli(["workflow", "start", "flaky-step", "--key", "one", "--json"]),
      );
      const { run } = JSON.parse(started.stdout);
      await t3.open(`/workflows?run=${run.runId}`);

      await expect(
        screen.getByRole("heading", "Flaky call finished", { exact: false }),
      ).toBeVisible({ timeout: 60_000 });
      await app.screenshot("flaky-step-completed");
      await expect(screen.getByText("Resume", { exact: true })).toHaveCount(0);
    } finally {
      await workflowsOn(false);
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(definition, { force: true })),
      );
    }
  },
);
