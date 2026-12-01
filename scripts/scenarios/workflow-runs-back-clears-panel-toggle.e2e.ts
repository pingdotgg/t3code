import { Exit, Scope } from "effect";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Returning to the runs list clears the panel toggle",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    const workflow = `narrow-report-${SecureRandom.uuidV4Unsafe()}`;
    const scope = await runPromise(Scope.make());
    await using _run = { [Symbol.asyncDispose]: () => runPromise(Scope.close(scope, Exit.void)) };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = path.join(T3_HOME, "workflows");
        yield* fs.makeDirectory(directory, { recursive: true });
        const file = path.join(directory, `${workflow}.ts`);
        yield* Effect.addFinalizer(() => fs.remove(file, { force: true }).pipe(Effect.orDie));
        yield* fs.writeFileString(
          file,
          `export default T3.workflow("${workflow}", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () { yield* T3.title("Weekly report"); }));`,
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const { workflowsEnabled } = yield* client["server.getSettings"]({});
        const restore = client["server.updateSettings"]({ patch: { workflowsEnabled } });
        yield* Effect.addFinalizer(() => restore.pipe(Effect.orDie));
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli(["workflow", "start", workflow, "--key", "one"]);
      }).pipe(Scope.provide(scope)),
    );

    await browser.setViewport({ width: 640, height: 800 });
    await t3.open("/workflows");
    const list = screen.getByRole("listitem").filter({ hasText: workflow });
    await list.getByRole("button", /Weekly report/).tap();
    await screen.getByRole("button", "Back to the list of runs").tap();
    await list.getByRole("button", /Weekly report/).waitFor();
    await screen.getByRole("button", "Toggle right panel").tap();
    await app.screenshot("after-trying-to-reopen-the-run");

    await expect(screen.getByRole("heading", "Weekly report", { exact: true })).toBeVisible();
  },
);
