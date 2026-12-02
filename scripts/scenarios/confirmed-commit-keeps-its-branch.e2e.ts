// @effect-diagnostics nodeBuiltinImport:off - the scenario uses a local text-generator fixture.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import { ProviderInstanceId, WS_METHODS } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test("A confirmed commit never lands on a different branch", WEB, async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  const remote = `${project}/../remote.git`;
  const git = async (...args: string[]) =>
    (await runPromise(run("git", args, { cwd: project }))).stdout.trim();
  await git("config", "user.name", "Scenario");
  await git("config", "user.email", "scenario@example.invalid");
  await git("config", "core.hooksPath", ".git/hooks");
  await git("init", "--bare", "--initial-branch=main", remote);
  await git("remote", "add", "origin", remote);
  await git("push", "-u", "origin", "main");
  await git("remote", "set-head", "origin", "main");
  await git("branch", "feature");
  const input = { project, title: "Commit notes", messages: ["Start"] };
  const thread = await t3.thread({ ...input, model: "default" }).catch((error: unknown) => {
    if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
      throw error;
    }
    return t3.thread(input);
  });
  await using generator = NodeHttp.createServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    const content = JSON.stringify({ subject: "Add notes", body: "" });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }).listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(generator, "listening");
  const address = generator.address();
  if (!address || typeof address === "string") throw new Error("Text generator did not bind");
  const instanceId = ProviderInstanceId.make("scenario-writer");
  await runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {
          sourceControlWriterModelSelection: { instanceId, model: "demo" },
          textGenerators: {
            [instanceId]: {
              kind: "openaiCompatible",
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
              apiKey: "",
              enabled: true,
            },
          },
        },
      });
    }).pipe(Effect.scoped),
  );
  await runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.writeFileString(`${project}/notes.txt`, "notes\n"),
    ),
  );

  const mainTip = await git("rev-parse", "main");
  await t3.open(thread);
  await screen.getByRole("button", "Commit & push", { exact: true }).tap();
  const confirm = screen.getByRole("button", "Commit & push to main", { exact: true });
  await confirm.waitFor();

  await runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const hook = `${project}/.git/hooks/post-index-change`;
      // Switch once the real index is written, at the same point as a concurrent terminal checkout.
      yield* fs.writeFileString(
        hook,
        '#!/bin/sh\n[ -z "$GIT_INDEX_FILE" ] || exit 0\ngit diff --cached --quiet -- notes.txt && exit 0\nrm .git/hooks/post-index-change\ngit switch --quiet feature\n',
        { mode: 0o755 },
      );
    }),
  );
  await confirm.tap();
  await screen.getByText(/^Action failed$/).waitFor();
  await app.screenshot("confirmed-commit-after-checkout-switch");
  expect(await git("log", "-1", "--format=%s", "feature")).toBe("Initial commit");
  expect(await git("branch", "--show-current")).toBe("feature");
  expect(await git("rev-parse", "main")).toBe(mainTip);
});
