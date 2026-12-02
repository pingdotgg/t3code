import { CommandId, ThreadId } from "@t3tools/contracts";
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
  "Continuing a rebuilt multi-repository worktree runs project setup",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", { ".gitignore": "/api/\n" });
    const repository = `${project}/api`;
    const git = (...args: string[]) => run("git", args, { cwd: repository });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(repository);
        yield* git("init", "--initial-branch=main");
        yield* git(
          "-c",
          "user.name=Scenario",
          "-c",
          "user.email=scenario@example.invalid",
          "commit",
          "--allow-empty",
          "-m",
          "API baseline",
        );
      }),
    );
    const { cli } = makeState(T3_HOME);
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
        const projectId = projects.find(({ workspaceRoot }) => workspaceRoot === project)?.id;
        if (!projectId) throw new Error("The scenario project was not registered");
        yield* client["projects.mutate"]({
          type: "project.update",
          commandId: CommandId.make(`track-api-${projectId}`),
          projectId,
          trackFolders: [{ path: repository, name: "api" }],
        });
        yield* client["server.updateSettings"]({
          patch: {
            projectSettingsOverrides: {
              [projectId]: {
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
        if (!projection.worktreePath) throw new Error("The thread has no linked worktree");
        return projection.worktreePath;
      }).pipe(Effect.scoped),
    );
    const exists = (file: string) =>
      runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(`${worktreePath}/${file}`)),
      );
    if (!(await exists("setup-ready")) || !(await exists("api/.git"))) {
      throw new Error("The original task folder was not prepared with its second worktree");
    }
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(worktreePath, { recursive: true })),
    );

    await t3.open(thread);
    await runPromise(cli(["thread", "send", thread.threadId, "Continue here", "--wait", "--json"]));
    await screen.getByText("Continue here", { exact: true }).waitFor();
    if (!(await exists("api/.git"))) throw new Error("The nested worktree was not restored");
    await app.screenshot("restored-multi-repository-worktree");
    expect(await exists("setup-ready")).toBe(true);
  },
);
