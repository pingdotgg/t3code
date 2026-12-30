import { writeFakeCli } from "@dume/provider-testing/fakeCli";
import { expect } from "e2e";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "Worktree checkout from a nested project leaves the shared checkout alone",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("monorepo", {
      "package/README.md": "The package is a project inside the monorepo.\n",
      "package/dume.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
    });
    const nested = `${project}/package`;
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
    const originalHead = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("switch", "-c", "review-source");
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
    await git("push", upstream, "review-source", "HEAD:refs/merge-requests/42/head");
    await git("reset", "--hard", originalHead);

    const mergeRequest = {
      iid: 42,
      title: "Changes in the package",
      state: "opened",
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
    const added = await runPromise(
      makeState(DUME_HOME).cli(["project", "add", nested, "--title", "Nested package"]),
    );
    const nestedProjectId = /Added project (\S+) /.exec(added.stdout)?.[1];
    if (!nestedProjectId) throw new Error("The nested project was not added.");
    dume.trackProject(nestedProjectId);

    // Repository grouping folds the nested project into the monorepo's picker row.
    await browser.addInitScript(() => {
      localStorage.setItem(
        "dume:client-settings:v1",
        JSON.stringify({ sidebarProjectGroupingMode: "separate" }),
      );
    });
    await dume.open("/");
    const projectPicker = browser.locator("[data-draft-project-trigger]");
    await projectPicker.tap();
    await screen.getByRole("option", "Nested package", { exact: true }).tap();
    await projectPicker.filter({ hasText: "Nested package" }).waitFor();
    await browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
      .first()
      .click();
    await screen.getByPlaceholder("Search refs...").fill("#42");
    const checkout = /Checkout (?:merge|pull|change) request/i;
    await screen.getByRole("option", checkout).tap();
    const dialog = screen.getByRole("dialog", checkout);
    await dialog.getByText("Changes in the package", { exact: true }).waitFor();
    await dialog.getByRole("button", "Worktree", { exact: true }).tap();
    const refusal = dialog.getByText(/already checked out in the main repo/);
    await expect
      .poll(async () => (await dialog.count()) === 0 || (await refusal.count()) > 0)
      .toBe(true);
    const currentHead = (await git("rev-parse", "HEAD")).stdout.trim();
    await app.screenshot("nested-project-worktree-checkout");
    expect((await refusal.count()) > 0).toBe(true);
    expect(currentHead).toBe(originalHead);
  },
);
