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
  "A failed worktree restore identifies the missing repository in a multi-repository thread",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const repositoryName = "inventory-api";
    const project = await t3.project("shop", { ".gitignore": `/${repositoryName}/\n` });
    const repository = `${project}/${repositoryName}`;
    const fs = await runPromise(FileSystem.FileSystem);
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: repository }));
    await runPromise(fs.makeDirectory(repository));
    await git("init", "--initial-branch=main");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Initial API commit",
    );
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
        if (!projection.branch || !projection.worktreePath) {
          throw new Error("The scenario did not create a worktree thread");
        }
        return { branch: projection.branch, worktreePath: projection.worktreePath };
      }).pipe(Effect.scoped),
    );
    const separator = worktreePath.includes("\\") ? "\\" : "/";
    const missingCheckout = `${worktreePath}${separator}${repositoryName}`;
    // T3 keeps its worktrees locked, and Git refuses to remove a locked one.
    await git("worktree", "unlock", missingCheckout);
    await git("worktree", "remove", missingCheckout);
    await git("switch", branch);

    await t3.open(thread);
    const composer = screen.getByRole("textbox");
    await composer.fill("Continue in the project");
    await composer.press("Enter");
    const error = browser.locator('[role="alert"][data-variant="error"]');
    await error.waitFor();
    await app.screenshot("nested-worktree-restore-failure");
    await expect(error).toContainText(missingCheckout);
  },
);
