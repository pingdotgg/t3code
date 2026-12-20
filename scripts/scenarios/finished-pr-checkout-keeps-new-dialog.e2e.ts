/// <reference lib="dom" />
import type {
  GitPreparePullRequestThreadResult,
  GitResolvePullRequestResult,
} from "@t3tools/contracts";
import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Finishing a checkout leaves another project's pull request dialog open",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const source = await t3.project("Source");
    const destination = await t3.project("Destination");
    for (const [name, cwd] of [
      ["source", source],
      ["destination", destination],
    ] as const) {
      await runPromise(
        run("git", ["remote", "add", "origin", `https://github.com/example/${name}.git`], { cwd }),
      );
    }
    const previous = await t3.thread({
      project: destination,
      title: "Destination work",
      messages: ["Start"],
    });
    const checkout = `${source}-review`;
    await runPromise(
      run("git", ["worktree", "add", "--quiet", "-b", "review-42", checkout], { cwd: source }),
    );

    await browser.addInitScript(
      ({ source, checkout }) => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            id: string;
            tag: string;
            payload: { cwd: string; reference: string };
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request") return send.call(this, data);
          const first = request.payload?.cwd === source;
          const pullRequest: GitResolvePullRequestResult["pullRequest"] = {
            number: first ? 42 : 43,
            title: first ? "Source changes" : "Destination changes",
            url: first
              ? "https://github.com/example/source/pull/42"
              : "https://github.com/example/destination/pull/43",
            baseBranch: "main",
            headBranch: first ? "change-42" : "change-43",
            state: "open",
          };
          const reply = (value: GitResolvePullRequestResult | GitPreparePullRequestThreadResult) =>
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  _tag: "Exit",
                  requestId: request.id,
                  exit: { _tag: "Success", value },
                }),
              }),
            );
          if (request.tag === "git.resolvePullRequest") {
            queueMicrotask(() => reply({ pullRequest }));
            return;
          }
          if (first && request.tag === "git.preparePullRequestThread") {
            document.documentElement.dataset.sourceCheckout = "pending";
            document.addEventListener(
              "release-source-checkout",
              () =>
                reply({
                  pullRequest,
                  branch: "review-42",
                  worktreePath: checkout,
                  isOnPullRequestHead: false,
                }),
              { once: true },
            );
            return;
          }
          return send.call(this, data);
        };
      },
      { source, checkout },
    );

    await t3.open(previous);
    await screen.getByRole("button", "New thread in Destination", { exact: true }).tap();
    const picker = browser.locator("[data-draft-project-trigger]:not([inert] *)");
    await picker.tap();
    await screen.getByRole("option", "Source", { exact: true }).tap();
    await picker.filter({ hasText: "Source" }).waitFor();

    const openCheckout = async (project: string, number: number) => {
      await browser
        .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:not([inert] *):visible')
        .first()
        .tap();
      await screen.getByPlaceholder("Search refs...").fill(`#${number}`);
      await screen.getByRole("option", /Checkout (?:pull|change) request/i).tap();
      const dialog = screen.getByRole("dialog", /Checkout (?:pull|change) request/i);
      await dialog.getByText(`${project} changes`, { exact: true }).waitFor();
      return dialog;
    };

    const first = await openCheckout("Source", 42);
    await first.getByRole("button", "Worktree", { exact: true }).tap();
    await browser.locator('html[data-source-checkout="pending"]').waitFor();
    await browser.evaluate(() => {
      history.back();
      return null;
    });
    await picker.filter({ hasText: "Destination" }).waitFor();
    const second = await openCheckout("Destination", 43);

    await browser.evaluate(() => {
      document.dispatchEvent(new Event("release-source-checkout"));
      return null;
    });
    await screen.getByText("Checked out, but not confirmed on the latest commit").waitFor();
    await app.screenshot("destination-dialog-after-source-checkout");
    await expect(second.getByText("Destination changes", { exact: true })).toBeVisible();
    const branch = await browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:not([inert] *):visible')
      .first()
      .getAttribute("aria-label");
    expect(branch).not.toContain("review-42");
  },
);
