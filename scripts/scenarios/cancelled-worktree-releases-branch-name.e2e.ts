import * as NodeNet from "node:net";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

const decodeLaunched = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

test(
  "Cancelling early worktree setup releases the requested branch name",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    const branch = "worktree-topic";
    const branchCreated = Promise.withResolvers<void>();
    const sockets = new Set<NodeNet.Socket>();
    const server = NodeNet.createServer((socket) => {
      sockets.add(socket);
      branchCreated.resolve();
    });
    using _gate = {
      [Symbol.dispose]() {
        for (const socket of sockets) socket.destroy();
        server.close();
      },
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing hook gate port");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hook = `${project}/.git/hooks/reference-transaction`;
        const gate = `${project}/.git/branch-gate.cjs`;
        yield* fs.writeFileString(
          gate,
          `require('node:net').connect(${address.port}, '127.0.0.1').resume();`,
        );
        yield* fs.writeFileString(
          hook,
          `#!/bin/sh
[ "$1" = committed ] || exit 0
while read -r old new ref; do
  [ "$ref" = refs/heads/${branch} ] || continue
  case "$old" in *[!0]*) continue ;; esac
  exec "${process.execPath}" "${gate}"
done
`,
        );
        yield* fs.chmod(hook, 0o755);
      }),
    );

    const launch = (model: string) =>
      makeState(T3_HOME)
        .cli([
          "thread",
          "start",
          project,
          "hello",
          "--worktree",
          "main",
          "--branch",
          branch,
          "--provider",
          "devReplay",
          "--model",
          model,
          "--json",
        ])
        .pipe(Effect.flatMap(({ stdout }) => decodeLaunched(stdout)));
    // Replay advertises only its default until discovery publishes the named recordings.
    const started = await runPromise(launch("default")).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return runPromise(launch("showcase"));
    });
    await branchCreated.promise;
    await t3.open(started);
    await screen.getByRole("button", "Cancel", { exact: true }).tap();
    await screen.getByText("Worktree setup cancelled", { exact: true }).waitFor();
    await app.screenshot("cancelled-before-checkout");
    await expect.poll(async () => (await git("branch", "--list", branch)).stdout.trim()).toBe("");
  },
);
