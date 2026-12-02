/// <reference lib="dom" />
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "A fork merge request checks out its head even when another worktree holds the bare branch name",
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
    await git("switch", "-c", "contributor-head");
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
    await git("push", fork, "HEAD:refs/heads/main");
    await git("push", upstream, "HEAD:refs/merge-requests/42/head");
    await git("switch", "-c", "local-work", "main");
    await git("worktree", "add", `${project}-local-main`, "main");

    const mergeRequest = {
      iid: 42,
      title: "The contributor's change",
      state: "opened",
      sha: head,
      web_url: "https://gitlab.scenario.invalid/example/demo/-/merge_requests/42",
      source_branch: "main",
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

    // Record the worktree the checkout reply hands to the draft.
    await browser.addInitScript(() => {
      const checkouts = new Set<string>();
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          for (const request of [JSON.parse(data)].flat()) {
            if (request?._tag === "Request" && request.tag === "git.preparePullRequestThread") {
              checkouts.add(String(request.id));
            }
          }
        }
        return send.call(this, data);
      };
      const listen = WebSocket.prototype.addEventListener;
      WebSocket.prototype.addEventListener = function (
        this: WebSocket,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type === "message") {
          listen.call(this, "message", (event: Event) => {
            const { data } = event as MessageEvent;
            for (const message of typeof data === "string" ? [JSON.parse(data)].flat() : []) {
              if (
                message?._tag === "Exit" &&
                message.exit?._tag === "Success" &&
                checkouts.has(String(message.requestId))
              ) {
                document.documentElement.dataset.scenarioCheckoutPath =
                  message.exit.value.worktreePath ?? "";
              }
            }
          });
        }
        return listen.call(this, type, listener, options);
      } as typeof WebSocket.prototype.addEventListener;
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

    const draftWorktree = await browser.evaluate(
      () => document.documentElement.dataset.scenarioCheckoutPath ?? null,
    );
    await app.screenshot("fork-merge-request-checkout");
    expect(draftWorktree).toBeTruthy();
    const inWorktree = async (cwd: string, ...args: string[]) =>
      (await runPromise(run("git", args, { cwd }))).stdout.trim();
    const opened = await inWorktree(draftWorktree ?? project, "rev-parse", "--show-toplevel");
    const targetMain = await inWorktree(`${project}-local-main`, "rev-parse", "--show-toplevel");
    const onTargetMain = opened === targetMain;
    const openedHead = await inWorktree(opened, "rev-parse", "HEAD");
    expect(!onTargetMain && openedHead === head).toBe(true);
  },
);
