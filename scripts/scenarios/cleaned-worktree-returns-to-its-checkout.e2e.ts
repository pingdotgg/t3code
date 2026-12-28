import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  "A thread resumed after worktree cleanup returns to the branch or commit it had checked out",
  WEB,
  async ({ t3, app, screen }) => {
    const { cli } = makeState(T3_HOME);
    const fs = await runPromise(FileSystem.FileSystem);
    const git = async (cwd: string, ...args: string[]) =>
      (await runPromise(run("git", args, { cwd }))).stdout.trim();
    const commit = (cwd: string, message: string) =>
      git(
        cwd,
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        message,
      );
    const withClient = <A, E, R>(
      use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E, R>,
    ) => rpcClient(T3_HOME, app.baseUrl ?? "").pipe(Effect.flatMap(use), Effect.scoped);
    const addReviewBranch = async (repository: string) => {
      await git(repository, "switch", "-c", "review-me");
      await commit(repository, "Review this commit");
      await git(repository, "switch", "main");
    };
    const checkedOut = async (cwd: string) =>
      `${(await git(cwd, "branch", "--show-current")) || "detached"}: ${await git(cwd, "log", "-1", "--format=%s")}`;

    const single = await t3.project("single");
    await addReviewBranch(single);
    const nested = ["switched", "detached", "renamed"] as const;
    const multi = await t3.project("multi", {
      ".gitignore": nested.map((name) => `/${name}/\n`).join(""),
    });
    for (const name of nested) {
      const repository = `${multi}/${name}`;
      await runPromise(fs.makeDirectory(repository));
      await git(repository, "init", "--initial-branch=main");
      await commit(repository, "Initial commit");
      await addReviewBranch(repository);
    }

    await runPromise(
      withClient((client) =>
        client.subscribeServerConfig({}).pipe(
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
        ),
      ).pipe(Effect.timeout("30 seconds")),
    );
    const start = async (project: string) => {
      const flags = ["--worktree", "main", "--provider", "devReplay", "--model", "multi-turn"];
      const started = await runPromise(
        cli(["thread", "start", project, "Start", ...flags, "--wait", "--json"]),
      );
      const thread = decodeThread(started.stdout);
      const { thread: projection } = await runPromise(
        withClient((client) => client["orchestration.getThreadProjection"](thread)),
      );
      if (!projection.worktreePath) throw new Error("The thread has no worktree");
      return { ...thread, worktreePath: projection.worktreePath };
    };
    const detachedThread = await start(single);
    const switchedThread = await start(single);
    const multiThread = await start(multi);
    const threads = [detachedThread, switchedThread, multiThread];

    await git(detachedThread.worktreePath, "switch", "--detach", "review-me");
    await git(switchedThread.worktreePath, "switch", "-c", "feature/other");
    await commit(switchedThread.worktreePath, "Other work");
    await git(multiThread.worktreePath, "switch", "-c", "feature/root");
    await commit(multiThread.worktreePath, "Root work");
    await git(`${multiThread.worktreePath}/switched`, "switch", "-c", "feature/checkout");
    await commit(`${multiThread.worktreePath}/switched`, "Checkout work");
    await git(`${multiThread.worktreePath}/detached`, "switch", "--detach", "review-me");
    await git(`${multiThread.worktreePath}/renamed`, "branch", "-m", "feature/renamed");
    await commit(`${multiThread.worktreePath}/renamed`, "Renamed work");

    const checkouts = {
      "single, detached": detachedThread.worktreePath,
      "single, switched": switchedThread.worktreePath,
      "multi, project switched": multiThread.worktreePath,
      "multi, nested switched": `${multiThread.worktreePath}/switched`,
      "multi, nested detached": `${multiThread.worktreePath}/detached`,
      "multi, nested renamed": `${multiThread.worktreePath}/renamed`,
    };
    const readAll = async () => {
      const states: Record<string, string> = {};
      for (const [name, cwd] of Object.entries(checkouts)) states[name] = await checkedOut(cwd);
      return states;
    };
    const before = await readAll();

    // Following a switch updates the thread, which would restart cleanup's wait after settling.
    await t3.open(switchedThread);
    await expect
      .poll(
        async () =>
          (
            await runPromise(
              withClient((client) =>
                client["orchestration.getThreadProjection"]({ threadId: switchedThread.threadId }),
              ),
            )
          ).thread.branch,
        { timeout: 30_000 },
      )
      .toBe("feature/other");

    const setSettledCleanup = (worktreeSettledAfterDays: number | null) =>
      runPromise(
        withClient((client) =>
          client["server.updateSettings"]({
            patch: { storageCleanup: { worktreeSettledAfterDays } },
          }),
        ),
      );
    await runPromise(
      withClient((client) =>
        Effect.forEach(
          threads,
          ({ threadId }) =>
            client["orchestration.dispatchCommand"]({
              type: "thread.settle",
              commandId: CommandId.make(`scenario:settle:${threadId}`),
              threadId,
            }),
          { discard: true },
        ),
      ),
    );
    await setSettledCleanup(0);
    try {
      await t3.open("/settings/maintenance");
      const deleteNow = screen.getByRole("button", "Delete now", { exact: true });
      // Cleanup keeps a thread settled less than a minute ago.
      const remaining = async () => {
        await deleteNow.tap();
        await deleteNow.waitFor();
        const found = await Promise.all(
          threads.map(({ worktreePath }) => runPromise(fs.exists(worktreePath))),
        );
        return found.filter(Boolean).length;
      };
      await expect.poll(remaining, { timeout: 90_000, interval: 5_000 }).toBe(0);
    } finally {
      await setSettledCleanup(null);
    }

    await t3.open(detachedThread);
    const composer = screen.getByRole("textbox");
    await composer.fill("Continue the review");
    await composer.press("Enter");
    await expect
      .poll(() => runPromise(fs.exists(`${detachedThread.worktreePath}/.git`)), { timeout: 30_000 })
      .toBe(true);
    for (const { threadId } of [switchedThread, multiThread])
      await runPromise(cli(["thread", "send", threadId, "Continue", "--wait", "--json"]));
    await app.screenshot("resumed-detached-thread");
    expect(await readAll()).toEqual(before);
  },
);
