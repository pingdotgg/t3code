import { CommandId, ThreadId } from "@dume/contracts/baseSchemas";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import { writeFakeCli } from "@dume/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "Retrying merged worktree cleanup reads a forge that has recovered",
  WEB,
  async ({ dume, app, screen }) => {
    const exists = (path: string) =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path)));
    const project = await dume.project("cleanup-demo");
    const upstream = `${project}-upstream.git`;
    const recovered = `${project}/../forge-recovered.json`;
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

    const branch = "merged-review";
    const worktree = `${DUME_HOME}/worktrees/cleanup-demo-merged-review`;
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
    ) => Effect.flatMap(rpcClient(DUME_HOME, app.baseUrl ?? ""), use);
    const setCleanup = (worktreeOnMerge: boolean) =>
      runPromise(
        withClient((client) =>
          client["server.updateSettings"]({ patch: { storageCleanup: { worktreeOnMerge } } }),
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
            modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch,
            worktreePath: worktree,
          });
        }),
      ).pipe(Effect.scoped),
    );
    try {
      writeFakeCli({
        directory: `${DUME_HOME}/bin`,
        name: "glab",
        source: `
          const { existsSync, readFileSync } = await import("node:fs");
          const [command, subcommand] = process.argv.slice(2);
          if (command === "mr" && subcommand === "list") {
            if (!existsSync(${JSON.stringify(recovered)})) {
              console.error("Temporary forge outage.");
              process.exit(1);
            }
            console.log(readFileSync(${JSON.stringify(recovered)}, "utf8"));
          } else {
            console.log("[]");
          }
        `,
      });
      await setCleanup(true);
      await dume.open("/settings/maintenance");
      const deleteNow = screen.getByRole("button", "Delete now", { exact: true });
      await deleteNow.tap();
      await screen.getByText(/Cleanup failed on/).waitFor();
      await deleteNow.waitFor();
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(
            recovered,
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
          ),
        ),
      );
      await deleteNow.tap();
      await expect.poll(() => exists(worktree), { timeout: 15_000 }).toBe(false);
      await deleteNow.waitFor();
      await app.screenshot("merged-worktree-cleanup-after-retry");
    } finally {
      await setCleanup(false);
      // Every scenario shares this server and its PATH, so the failing glab must not outlive this one.
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          Effect.forEach(
            ["glab", "glab-stub.mjs", "glab-env.json"],
            (name) => fs.remove(`${DUME_HOME}/bin/${name}`, { force: true }),
            { discard: true },
          ),
        ),
      );
    }
  },
);
