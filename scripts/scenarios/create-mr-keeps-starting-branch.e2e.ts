import { writeFakeCli } from "@dume/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

test(
  "Creating a merge request keeps the branch the action started on",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const remote = `${project}-remote.git`;
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    const mergeRequest = {
      iid: 42,
      title: "Other branch work",
      state: "opened",
      source_branch: "other",
      target_branch: "main",
      source_project_id: 1,
      target_project_id: 1,
      web_url: "https://gitlab.scenario.invalid/example/demo/-/merge_requests/42",
    };
    writeFakeCli({
      directory: `${DUME_HOME}/bin`,
      name: "glab",
      source: `
      const args = process.argv.slice(2);
      if (args[0] === "--version") console.log("glab 1.99.0");
      else if (args[0] === "auth") console.log("gitlab.scenario.invalid\\n  ✓ Logged in to gitlab.scenario.invalid as scenario");
      else if (args[0] === "api" && args[1] === "projects/:fullpath") console.log('{"default_branch":"main"}');
      else if (args[0] === "mr" && args[1] === "list" && args[args.indexOf("--source-branch") + 1] === "other") {
        console.log(${JSON.stringify(JSON.stringify([mergeRequest]))});
      } else console.log("[]");
    `,
    });
    const localSsh = writeFakeCli({
      directory: `${project}/../bin`,
      name: "local-git-ssh",
      source: `const { spawnSync } = await import("node:child_process");
      const result = spawnSync("git-upload-pack", [${JSON.stringify(remote)}], { stdio: "inherit" });
      process.exit(result.status ?? 1);`,
    });
    await git("init", "--bare", "--initial-branch=main", remote);
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");
    await git("config", "core.hooksPath", ".git/hooks");
    await git("config", "ssh.variant", "simple");
    await git("config", "core.sshCommand", JSON.stringify(localSsh));
    await git("remote", "add", "origin", "git@gitlab.scenario.invalid:example/demo.git");
    await git("remote", "set-url", "--push", "origin", remote);
    await git("push", "-u", "origin", "main");
    await git("remote", "set-head", "origin", "main");
    await git("switch", "-c", "other");
    await git("commit", "--allow-empty", "-m", "Other branch work");
    await git("push", "-u", "origin", "other");
    await git("switch", "-c", "feature", "main");
    await git("push", "-u", "origin", "feature");
    await git("commit", "--allow-empty", "-m", "Feature work");

    const input = { project, title: "Feature work", messages: ["Start"] };
    const thread = await dume.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay."))
        throw error;
      return dume.thread(input);
    });
    // Apply the external checkout while Git is pushing, after it resolved the source ref.
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.writeFileString(
          `${project}/.git/hooks/pre-push`,
          "#!/bin/sh\ngit switch --quiet other\n",
          { mode: 0o755 },
        ),
      ),
    );

    await dume.open(thread, { threadDetailsItems: { gitActions: true } });
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Create MR", { exact: true }).tap();
    await screen.getByText(/^Opened MR #42$|^Created MR$|^Action failed$/).waitFor();
    await app.screenshot("merge-request-after-checkout-switch");
    expect(await screen.getByText("Opened MR #42", { exact: true }).isVisible()).toBe(false);
    await screen.getByText(/feature is no longer checked out/).waitFor();
    const gitOutput = async (...args: string[]) => (await git(...args)).stdout.trim();
    expect(await gitOutput("branch", "--show-current")).toBe("other");
    expect(await gitOutput("--git-dir", remote, "rev-parse", "feature")).toBe(
      await gitOutput("rev-parse", "feature"),
    );
  },
);
