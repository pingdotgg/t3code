import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Refreshing a merge request preserves the upstream of a different branch",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      "t3.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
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
    await git("push", upstream, "main");
    await git("branch", "review-source");
    await git("branch", "separate-work");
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
    await git(
      "push",
      upstream,
      "HEAD:refs/heads/review-source",
      "HEAD:refs/merge-requests/42/head",
    );
    await git("switch", "main");
    await git("push", upstream, "main:refs/heads/separate-work");
    await git("fetch", "origin");
    await git("branch", "--set-upstream-to=origin/separate-work", "separate-work");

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
    const shim = writeFakeCli({
      directory: `${T3_HOME}/bin`,
      name: "git",
      source: `
        import { spawnSync } from "node:child_process";
        import { dirname, delimiter } from "node:path";
        import { fileURLToPath } from "node:url";
        process.env.PATH = process.env.PATH.split(delimiter)
          .filter((entry) => entry !== dirname(fileURLToPath(import.meta.url))).join(delimiter);
        const args = process.argv.slice(2);
        // Switch after T3 finds the worktree and before it reads the worktree's branch again.
        if (process.cwd() === ${JSON.stringify(checkoutPath)} &&
            args.join(" ") === "rev-parse --verify @{upstream}^{commit}") {
          const switched = spawnSync("git", ["switch", "--quiet", "separate-work"], { stdio: "inherit" });
          if (switched.status !== 0) process.exit(switched.status ?? 1);
        }
        const result = spawnSync("git", args, { stdio: "inherit" });
        process.exit(result.status ?? 1);
      `,
    });
    try {
      await dialog.getByRole("button", "Worktree", { exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });
      const tracked = (
        await git("rev-parse", "--abbrev-ref", "separate-work@{upstream}")
      ).stdout.trim();
      await app.screenshot("merge-request-checkout-after-switch");
      // Without the switch this scenario would not exercise the race at all.
      const checkedOut = (
        await runPromise(run("git", ["branch", "--show-current"], { cwd: checkoutPath }))
      ).stdout.trim();
      expect(checkedOut).toBe("separate-work");
      expect(tracked).toBe("origin/separate-work");
      const reviewTracked = (
        await git("rev-parse", "--abbrev-ref", "review-source@{upstream}")
      ).stdout.trim();
      expect(reviewTracked).toBe("origin/review-source");
    } finally {
      await runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(shim)));
    }
  },
);
