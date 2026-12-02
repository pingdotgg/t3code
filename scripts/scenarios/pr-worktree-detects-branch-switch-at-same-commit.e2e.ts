import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "A merge request checkout detects a branch switch at the same commit",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      "t3.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
    });
    const checkoutPath = `${project}-existing-worktree`;
    const upstream = `${project}-upstream.git`;
    const fetchLog = `${project}-fetch.log`;
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("init", "--bare", upstream);
    await git("remote", "add", "origin", "git@gitlab.scenario.invalid:example/demo.git");
    const localSsh = writeFakeCli({
      directory: `${project}/../bin`,
      name: "local-git-ssh",
      source: `const { spawnSync } = await import("node:child_process");
        const { appendFileSync } = await import("node:fs");
        // Only a fetch from the reused worktree triggers the concurrent switch.
        if (process.cwd() === ${JSON.stringify(checkoutPath)} &&
            spawnSync("git", ["branch", "--show-current"], { encoding: "utf8" }).stdout.trim() === "review-source") {
          const switched = spawnSync("git", ["switch", "separate-work"], { stdio: ["ignore", 2, 2] });
          if (switched.status !== 0) process.exit(1);
          appendFileSync(${JSON.stringify(fetchLog)}, "switched\\n");
        }
        const result = spawnSync("git-upload-pack", [${JSON.stringify(upstream)}], { stdio: "inherit" });
        if (process.cwd() === ${JSON.stringify(checkoutPath)}) {
          appendFileSync(${JSON.stringify(fetchLog)}, \`fetch \${result.status}\\n\`);
        }
        process.exit(result.status ?? 1);`,
    });
    await git("config", "ssh.variant", "simple");
    await git("config", "core.sshCommand", JSON.stringify(localSsh));
    await git("push", upstream, "main");
    await git("branch", "review-source");
    await git("worktree", "add", checkoutPath, "review-source");
    await git("switch", "-c", "contributor-head");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "New merge request commit",
    );
    const mergeRequestHead = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("branch", "separate-work", mergeRequestHead);
    await git(
      "push",
      upstream,
      "HEAD:refs/heads/review-source",
      "HEAD:refs/merge-requests/42/head",
    );
    await git("switch", "main");

    const mergeRequest = {
      iid: 42,
      title: "Changes for review",
      state: "opened",
      sha: mergeRequestHead,
      web_url: "https://gitlab.scenario.invalid/example/demo/-/merge_requests/42",
      source_branch: "review-source",
      target_branch: "main",
    };
    writeFakeCli({
      directory: `${T3_HOME}/bin`,
      name: "glab",
      source: `
        const [command, subcommand] = process.argv.slice(2);
        console.log(command === "mr" && subcommand === "view"
          ? JSON.stringify(${JSON.stringify(mergeRequest)}) : "[]");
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
    await dialog.getByText("Changes for review", { exact: true }).waitFor();
    await dialog.getByRole("button", "Worktree", { exact: true }).tap();
    await dialog.waitFor({ state: "hidden" });

    const switchedBranch = (
      await git("-C", checkoutPath, "branch", "--show-current")
    ).stdout.trim();
    if (switchedBranch !== "separate-work") {
      throw new Error("The worktree did not switch to the other branch during fetch");
    }
    // The switch must land before fetches that all succeed, so the warning comes from the branch check.
    const fetches = (await runPromise(run("cat", [fetchLog]))).stdout.trim().split("\n");
    const worktreeHead = (await git("-C", checkoutPath, "rev-parse", "HEAD")).stdout.trim();
    if (
      fetches[0] !== "switched" ||
      !fetches.includes("fetch 0") ||
      fetches.some((line) => line.startsWith("fetch ") && line !== "fetch 0") ||
      worktreeHead !== mergeRequestHead
    ) {
      throw new Error(`The reused worktree did not fetch the merge request head: ${fetches}`);
    }
    const warning = screen.getByText("Checked out, but not confirmed on the latest commit", {
      exact: true,
    });
    await app.screenshot("worktree-on-another-branch-at-the-same-commit");
    expect(await warning.isVisible()).toBe(true);
  },
);
