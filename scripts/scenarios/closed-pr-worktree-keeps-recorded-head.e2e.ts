import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "A new worktree for a closed merge request checks out the recorded head",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      "t3.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
    });
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    const upstream = `${project}-upstream.git`;
    const fork = `${project}-fork.git`;
    await git("init", "--bare", upstream);
    await git("init", "--bare", fork);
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
    await git("switch", "-c", "review-source");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "The contributor's change",
    );
    const head = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("push", upstream, "HEAD:refs/merge-requests/42/head");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Follow-up after the merge request closed",
    );
    await git("push", fork, "review-source");
    await git("switch", "main");
    await git("branch", "-D", "review-source");

    const mergeRequest = {
      iid: 42,
      title: "The contributor's change",
      state: "closed",
      sha: head,
      web_url: "https://gitlab.scenario.invalid/example/demo/-/merge_requests/42",
      source_branch: "review-source",
      target_branch: "main",
      source_project_id: 2,
      target_project_id: 1,
    };
    writeFakeCli({
      directory: `${T3_HOME}/bin`,
      name: "glab",
      source: `
        const [command, subcommand] = process.argv.slice(2);
        if (command === "mr" && subcommand === "view") {
          console.log(JSON.stringify(${JSON.stringify(mergeRequest)}));
        } else if (command === "api" && subcommand === "projects/2") {
          console.log(JSON.stringify({ path_with_namespace: "contributor/demo" }));
        } else if (command === "api" && subcommand === "projects/contributor%2Fdemo") {
          console.log(JSON.stringify(${JSON.stringify({
            path_with_namespace: "contributor/demo",
            web_url: fork,
            http_url_to_repo: fork,
            ssh_url_to_repo: fork,
          })}));
        } else {
          console.log("[]");
        }
      `,
    });

    await t3.open("/");
    await browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
      .first()
      .click();
    await screen.getByPlaceholder("Search refs...").fill("#42");
    const checkout = /Checkout (?:merge|pull|change) request/i;
    await screen.getByRole("option", checkout).tap();
    const dialog = screen.getByRole("dialog", checkout);
    await dialog.getByText("The contributor's change", { exact: true }).waitFor();
    await dialog.getByRole("button", "Worktree", { exact: true }).tap();
    await dialog.waitFor({ state: "hidden" });

    const worktrees = (await git("worktree", "list", "--porcelain")).stdout;
    await app.screenshot("closed-merge-request-checkout");
    expect(worktrees.includes(`HEAD ${head}\n`)).toBe(true);
  },
);
