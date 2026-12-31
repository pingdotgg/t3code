/// <reference lib="dom" />
import { writeFakeCli } from "@dume/provider-testing/fakeCli";
import { expect } from "e2e";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

test(
  "A merged request recognizes a local branch already at its recorded head",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo", {
      "dume.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
    });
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
    // The warning toast dismisses itself, so record whether it ever appears.
    await browser.evaluate(() => {
      const seen = () => document.body.textContent?.includes("not confirmed on the latest commit");
      new MutationObserver(() => {
        if (seen()) document.body.dataset.offHeadWarning = "shown";
      }).observe(document.body, { childList: true, characterData: true, subtree: true });
      return null;
    });
    await dialog.getByRole("button", "Worktree", { exact: true }).tap();
    await dialog.waitFor({ state: "hidden" });

    const checkedOut = (await git("worktree", "list", "--porcelain")).stdout;
    if (!checkedOut.includes(`HEAD ${mergeRequestHead}\nbranch refs/heads/review-source\n`)) {
      throw new Error("The new worktree did not check out the recorded merge request head");
    }
    await app.screenshot("merged-request-head-already-local");
    expect(await browser.evaluate(() => "offHeadWarning" in document.body.dataset)).toBe(false);
  },
);
