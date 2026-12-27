import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A message a workflow sends names the workflow and opens its run",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({
      project,
      title: "Fix the login redirect",
      messages: ["Open a pull request for the login fix"],
    });
    const file = `${T3_HOME}/workflows/review-notes.ts`;
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(file, { force: true });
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
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(
          file,
          `export default T3.workflow("review-notes", { version: 1, payload: Schema.Struct({}) },
          Effect.fn(function* () {
            yield* T3.title("Review of the login fix");
            yield* T3.agent("fix", {
              thread: { threadId: "${thread.threadId}" },
              brief: "Make these changes and push.\\n\\n1. Keep the query string on redirect.\\n2. Cover the signed-out case.",
            });
          }));`,
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
        yield* makeState(T3_HOME).cli(["workflow", "start", "review-notes", "--key", "one"]);
      }).pipe(Effect.scoped),
    );

    await t3.open(thread);
    await screen.getByText("Make these changes and push.", { exact: false }).waitFor();
    await app.screenshot("workflow-message");

    const sender = screen.getByRole("button", "Sent by workflow review-notes", { exact: true });
    await expect(sender).toBeVisible();
    await sender.tap();
    await expect(
      screen.getByRole("heading", "Review of the login fix", { exact: true }),
    ).toBeVisible();
    await app.screenshot("workflow-run");
  },
);
