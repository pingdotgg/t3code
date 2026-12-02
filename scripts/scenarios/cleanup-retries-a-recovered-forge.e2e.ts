import { CommandId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Retrying merged worktree cleanup reads a forge that has recovered",
  WEB,
  async ({ t3, app, screen }) => {
    const exists = (path: string) =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path)));
    // The scenario server outlives this test, so its fake glab must leave its PATH afterwards.
    const removeGlab = () =>
      runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          Effect.forEach(
            ["glab", "glab-stub.mjs", "glab-env.json"],
            (name) => fs.remove(`${T3_HOME}/bin/${name}`, { force: true }),
            { discard: true },
          ),
        ),
      );
    try {
      const project = await t3.project("cleanup-demo");
      const upstream = `${project}-upstream.git`;
      const forge = `${project}/../forge-state`;
      const writeForge = (state: string) =>
        runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(forge, state)));
      const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
      await git("init", "--bare", upstream);
      await git("remote", "add", "origin", "git@gitlab.scenario.invalid:example/demo.git");
      const localSsh = writeFakeCli({
        directory: `${project}/../bin`,
        name: "local-git-ssh",
        source: `const { spawnSync } = await import("node:child_process");
        const result = spawnSync("git-upload-pack", [${JSON.stringify(upstream)}], { stdio: "inherit" });
        process.exit(result.status ?? 1);`,
      });
      await git("config", "ssh.variant", "simple");
      await git("config", "core.sshCommand", JSON.stringify(localSsh));
      await git("push", upstream, "main");
      await git("fetch", "origin");
      await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      await writeForge("[]");
      writeFakeCli({
        directory: `${T3_HOME}/bin`,
        name: "glab",
        source: `
        const { readFileSync } = await import("node:fs");
        const [command, subcommand] = process.argv.slice(2);
        const state = readFileSync(${JSON.stringify(forge)}, "utf8");
        if (command === "mr" && subcommand === "list" && state === "outage") {
          console.error("Temporary forge outage.");
          process.exit(1);
        }
        console.log(command === "mr" && subcommand === "list" ? state : "[]");
      `,
      });
      const branch = "merged-review";
      const worktree = `${T3_HOME}/worktrees/cleanup-demo-merged-review`;
      await git("worktree", "add", "-b", branch, worktree);
      const gitInWorktree = (...args: string[]) => runPromise(run("git", args, { cwd: worktree }));
      await gitInWorktree(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Merged review changes",
      );
      const head = (await gitInWorktree("rev-parse", "HEAD")).stdout.trim();
      await git("push", upstream, branch);
      await git("fetch", "origin", branch);
      await gitInWorktree("branch", "--set-upstream-to", `origin/${branch}`);

      await git("merge", "--ff-only", branch);
      await git("push", upstream, "main");

      const withClient = <A, E, R>(
        use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E, R>,
      ) => Effect.flatMap(rpcClient(T3_HOME, app.baseUrl ?? ""), use);
      const setCleanup = (worktreeOnMerge: boolean) =>
        runPromise(
          withClient((client) =>
            client["server.updateSettings"]({ patch: { storageCleanup: { worktreeOnMerge } } }),
          ).pipe(Effect.scoped),
        );
      const lastReport = () =>
        runPromise(
          withClient((client) =>
            Stream.runHead(client["server.getStorageCleanupReport"]({})).pipe(
              Effect.map(Option.getOrNull),
            ),
          ).pipe(Effect.scoped),
        );
      await runPromise(
        withClient((client) =>
          Effect.gen(function* () {
            const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
            const projectId = projects.find((entry) => entry.workspaceRoot === project)?.id;
            if (!projectId) throw new Error("The cleanup project was not found.");
            yield* client["orchestration.dispatchCommand"]({
              type: "thread.create",
              commandId: CommandId.make("scenario:cleanup-retry"),
              threadId: ThreadId.make("scenario:cleanup-retry"),
              projectId,
              title: "Merged review",
              createdBy: "user",
              creationSource: "web",
              modelSelection: {
                instanceId: ProviderInstanceId.make("devReplay"),
                model: "showcase",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch,
              worktreePath: worktree,
            });
          }),
        ).pipe(Effect.scoped),
      );
      await setCleanup(true);
      try {
        await t3.open("/settings/maintenance");
        const deleteNow = screen.getByRole("button", "Delete now", { exact: true });
        const tapAndWaitForRun = async () => {
          const before = (await lastReport())?.finishedAt;
          await deleteNow.tap();
          await expect
            .poll(
              async () => {
                const report = await lastReport();
                return report?.trigger === "manual" && report.finishedAt !== before;
              },
              { timeout: 15_000 },
            )
            .toBe(true);
        };
        // Cleanup runs one sweep at a time, so the forge goes down only after the sweep that
        // enabling cleanup queued has finished, and the outage is cached by the manual run.
        await tapAndWaitForRun();
        await writeForge("outage");
        await tapAndWaitForRun();
        await screen.getByText(/Cleanup failed on/).waitFor();
        expect(await exists(worktree)).toBe(true);
        await writeForge(
          JSON.stringify([
            {
              iid: 42,
              title: "Merged review changes",
              state: "merged",
              sha: head,
              web_url: "https://gitlab.scenario.invalid/example/demo/-/merge_requests/42",
              source_branch: branch,
              target_branch: "main",
            },
          ]),
        );
        await tapAndWaitForRun();

        await app.screenshot("merged-worktree-cleanup-after-retry");
        expect(await exists(worktree)).toBe(false);
      } finally {
        await setCleanup(false);
      }
    } finally {
      await removeGlab();
    }
  },
);
