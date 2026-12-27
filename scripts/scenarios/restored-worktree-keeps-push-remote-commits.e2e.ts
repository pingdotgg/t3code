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
  "Restoring a deleted thread branch keeps commits published to its push remote",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const git = async (cwd: string, ...args: string[]) =>
      (await runPromise(run("git", args, { cwd }))).stdout.trim();
    for (const remote of ["origin", "publish"]) {
      const bare = `${project}/../${remote}.git`;
      await git(project, "init", "--bare", "--initial-branch=main", bare);
      await git(project, "remote", "add", remote, bare);
    }
    await git(project, "push", "-u", "origin", "main");
    await git(project, "config", "remote.pushDefault", "publish");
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
    const { branch, worktreePath } = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        const { thread: projection } = yield* client["orchestration.getThreadProjection"](thread);
        if (!projection.worktreePath || !projection.branch) {
          throw new Error("The thread has no linked worktree");
        }
        return { branch: projection.branch, worktreePath: projection.worktreePath };
      }).pipe(Effect.scoped),
    );
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.writeFileString(`${worktreePath}/published.txt`, "Work published from the thread\n"),
      ),
    );
    await git(worktreePath, "add", "published.txt");
    await git(
      worktreePath,
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "-m",
      "Publish work from the thread",
    );
    const publishedTip = await git(worktreePath, "rev-parse", "HEAD");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client["git.runStackedAction"]({
          actionId: "publish-thread",
          action: "push",
          cwd: worktreePath,
          expectedBranch: branch,
          threadId: thread.threadId,
        }).pipe(Stream.runDrain);
      }).pipe(Effect.scoped),
    );
    if ((await git(project, "rev-parse", `refs/remotes/publish/${branch}`)) !== publishedTip) {
      throw new Error("The thread tip was not published to the configured push remote");
    }
    // T3 keeps its worktrees locked, and Git refuses to remove a locked one.
    await git(project, "worktree", "unlock", worktreePath);
    await git(project, "worktree", "remove", worktreePath);
    await git(project, "branch", "-D", branch);

    await t3.open(thread);
    await runPromise(cli(["thread", "send", thread.threadId, "Continue here", "--wait", "--json"]));
    await screen.getByText("Continue here", { exact: true }).waitFor();
    await app.screenshot("restored-published-branch");
    expect(await git(worktreePath, "log", "-1", "--format=%s")).toBe(
      "Publish work from the thread",
    );
  },
);
