import * as NodeNet from "node:net";
import { CommandId, EnvironmentHttpApi, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A follow-up does not hide a later background setup failure",
  WEB,
  async ({ t3, app, screen }) => {
    const gate = NodeNet.createServer({ pauseOnConnect: true });
    const connected = Promise.withResolvers<NodeNet.Socket>();
    let socket: NodeNet.Socket | undefined;
    gate.once("connection", (accepted) => {
      socket = accepted;
      connected.resolve(accepted);
    });
    await new Promise<void>((resolve, reject) => {
      gate.once("error", reject);
      gate.listen(0, "127.0.0.1", resolve);
    });
    using _gate = {
      [Symbol.dispose]: () => {
        socket?.destroy();
        gate.close();
      },
    };
    const address = gate.address();
    if (!address || typeof address === "string") throw new Error("Missing setup gate port");
    const project = await t3.project("failing-background-setup", {
      "setup.cjs": `require('node:net').connect(${address.port}, '127.0.0.1').on('end', () => {
      console.error('Could not prepare the demo');
      process.exitCode = 1;
    }).resume();`,
    });
    await runPromise(
      Effect.gen(function* () {
        const { stdout: token } = yield* makeState(T3_HOME).cli([
          "auth",
          "session",
          "issue",
          "--token-only",
        ]);
        const headers = { authorization: `Bearer ${token.trim()}` };
        const http = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: app.baseUrl });
        const { projects } = yield* http.projects.snapshot({ headers });
        const entry = projects.find(({ workspaceRoot }) => workspaceRoot === project);
        if (!entry) throw new Error("The scenario project was not registered");
        yield* http.projects.mutate({
          headers,
          payload: {
            type: "project.update",
            commandId: CommandId.make(`setup-script-${entry.id}`),
            projectId: entry.id,
            scripts: [
              {
                id: "prepare-demo",
                name: "Prepare demo",
                command: "node setup.cjs",
                icon: "play",
                runOnWorktreeCreate: true,
                async: true,
              },
            ],
          },
        });
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            const providers =
              event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : [];
            return providers.some(
              (provider) =>
                provider.instanceId === "devReplay" &&
                provider.models.some((model) => model.slug === "showcase"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.timeout("30 seconds")),
    );
    const { cli } = makeState(T3_HOME);
    const { stdout } = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Review the demo",
        "--worktree",
        "main",
        "--provider",
        "devReplay",
        "--model",
        "showcase",
        "--wait",
        "--json",
      ]),
    );
    const setup = await Promise.race([
      connected.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("The setup script never started")), 30_000).unref(),
      ),
    ]);
    const thread = JSON.parse(stdout) as { threadId: string };
    await t3.open(thread);
    await runPromise(cli(["thread", "send", thread.threadId, "Check the demo again", "--wait"]));
    await screen.getByText("Check the demo again", { exact: true }).last().waitFor();

    setup.end();
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client.subscribeWorktreeSetup({ threadId: ThreadId.make(thread.threadId) }).pipe(
          Stream.filter(
            (snapshot) =>
              snapshot?.phase === "done" &&
              snapshot.stages.some(
                (stage) => stage.id === "setup-script" && stage.status === "failed",
              ),
          ),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("15 seconds")),
    );
    await app.screenshot("setup-failed-after-follow-up");
    await expect(
      screen.getByText("Worktree ready, setup script failed", { exact: true }),
    ).toBeVisible();
  },
);
