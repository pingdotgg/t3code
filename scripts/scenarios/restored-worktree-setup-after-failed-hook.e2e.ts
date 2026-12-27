import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodeThread = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ threadId: ThreadId })),
);

test(
  "Continuing after a failed checkout hook still runs restored worktree setup",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const { cli } = makeState(T3_HOME);
    await runPromise(
      Effect.gen(function* () {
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
                provider.models.some(({ slug }) => slug === "multi-turn"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );
    const started = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Start",
        "--worktree",
        "main",
        "--provider",
        "devReplay",
        "--model",
        "multi-turn",
        "--wait",
        "--json",
      ]),
    );
    const thread = decodeThread(started.stdout);
    const worktreePath = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        const { thread: projection } = yield* client["orchestration.getThreadProjection"](thread);
        yield* client["server.updateSettings"]({
          patch: {
            projectSettingsOverrides: {
              [projection.projectId]: {
                defaultProjectScripts: [
                  {
                    id: "prepare",
                    name: "Prepare",
                    command: "touch setup-ready",
                    icon: "play",
                    runOnWorktreeCreate: true,
                    async: false,
                  },
                ],
              },
            },
          },
        });
        if (!projection.worktreePath) throw new Error("The thread has no linked worktree");
        return projection.worktreePath;
      }).pipe(Effect.scoped),
    );
    // T3 keeps its worktrees locked, and Git refuses to remove a locked one.
    await runPromise(run("git", ["worktree", "unlock", worktreePath], { cwd: project }));
    await runPromise(run("git", ["worktree", "remove", worktreePath], { cwd: project }));

    await t3.open(thread);
    const exists = (file: string) =>
      runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(`${worktreePath}/${file}`)),
      );
    // A local hooks path keeps a global core.hooksPath from hiding the hook.
    const hooks = `${project}/.git/scenario-hooks`;
    const hook = `${hooks}/post-checkout`;
    await runPromise(run("git", ["config", "core.hooksPath", hooks], { cwd: project }));
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(hooks, { recursive: true });
        yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
        yield* fs.chmod(hook, 0o755);
      }),
    );
    const failed = await runPromise(
      cli(["thread", "send", thread.threadId, "Continue here", "--wait", "--json"], [1]),
    );
    if (!failed.stderr.includes("Could not recreate the worktree")) {
      throw new Error("The hook did not fail the restore");
    }
    await runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(hook)));
    await runPromise(cli(["thread", "send", thread.threadId, "Try again", "--wait", "--json"]));
    await screen.getByText("Try again", { exact: true }).waitFor();
    await app.screenshot("after-retrying-checkout");
    expect(await exists("setup-ready")).toBe(true);
  },
);
