import { writeFakeCli } from "@dume/provider-testing/fakeCli";
import { expect } from "e2e";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

test(
  "Reusing a merged request's worktree keeps the recorded head",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo", {
      "dume.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
    });
    const checkoutPath = `${project}-existing-worktree`;
    const upstream = `${project}-upstream.git`;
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
    await git("switch", "-c", "review-source");
    const commit = (subject: string) =>
      git(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        subject,
      );
    await commit("Head at merge");
    const mergeRequestHead = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("switch", "-c", "later-work");
    await commit("Work after merge");
    // The host no longer advertises refs/merge-requests/42/head.
    await git("push", upstream, "HEAD:refs/heads/review-source");
    await git("switch", "main");
    await git("merge", "--ff-only", "review-source");
    await git("push", upstream, "main");

    await git("worktree", "add", checkoutPath, "review-source");
    const mergeRequest = {
      iid: 42,
      title: "Changes for review",
      state: "merged",
      sha: mergeRequestHead,
      web_url: "https://gitlab.scenario.invalid/example/demo/-/merge_requests/42",
      source_branch: "review-source",
      target_branch: "main",
    };
    writeFakeCli({
      directory: `${DUME_HOME}/bin`,
      name: "glab",
      source: `
        const [command, subcommand] = process.argv.slice(2);
        console.log(command === "mr" && subcommand === "view"
          ? JSON.stringify(${JSON.stringify(mergeRequest)}) : "[]");
      `,
    });
    await dume.open("/");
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

    const subject = (await git("-C", checkoutPath, "log", "-1", "--format=%s")).stdout.trim();
    await app.screenshot("reused-merge-request-worktree");
    expect(subject).toBe("Head at merge");
    // The draft must land in the reused worktree, confirmed on the request head.
    await expect(
      browser.locator('[data-composer-shortcut~="composer.workspace"]:visible').first(),
    ).toContainText("Current worktree");
    await expect(
      screen.getByText("Checked out, but not confirmed on the latest commit"),
    ).toHaveCount(0);
    const checkoutHead = (await git("-C", checkoutPath, "rev-parse", "HEAD")).stdout.trim();
    expect(checkoutHead).toBe(mergeRequestHead);
  },
);
