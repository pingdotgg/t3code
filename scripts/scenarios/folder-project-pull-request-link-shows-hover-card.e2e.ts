/// <reference lib="dom" />
import type { PullRequestPreview } from "@dume/contracts/pullRequest";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./dume.ts";

const URL = "https://github.com/octocat/Hello-World/pull/1";

test(
  "A pull request link in a folder of several repositories shows its hover card",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const workspace = await dume.project("shop", { "api/README.md": "", "web/README.md": "" });
    // The folder has no remote of its own; its repositories each have theirs.
    await runPromise(
      Effect.gen(function* () {
        for (const folder of ["api", "web"]) {
          yield* run("git", ["init", "--quiet", "--initial-branch=main"], {
            cwd: `${workspace}/${folder}`,
          });
        }
        yield* run(
          "git",
          ["remote", "add", "origin", "https://github.com/octocat/Hello-World.git"],
          { cwd: `${workspace}/api` },
        );
      }),
    );
    // The scenario has no GitHub credential, so only the preview read answers here.
    await browser.addInitScript((url) => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request: {
          _tag: string;
          tag: string;
          id: string;
          payload?: { projectId?: string; repository?: string; number?: number };
        } | null = typeof data === "string" ? JSON.parse(data) : null;
        if (request?._tag !== "Request" || request.tag !== "pullRequests.preview") {
          return send.call(this, data);
        }
        const preview: PullRequestPreview = {
          number: 1,
          title: "Edited README via GitHub",
          url,
          projectId: request.payload!.projectId as PullRequestPreview["projectId"],
          repository: request.payload!.repository!,
          author: null,
          isDraft: false,
          state: "open",
          createdAt: "2011-01-26T19:01:12Z",
        };
        queueMicrotask(() =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                _tag: "Exit",
                requestId: request.id,
                exit: { _tag: "Success", value: preview },
              }),
            }),
          ),
        );
      };
    }, URL);
    const thread = await dume.thread({
      project: workspace,
      title: "Hello World review",
      messages: [`Please look at ${URL}`],
    });
    await dume.open(thread);
    await screen.getByRole("button", /^Agent Please/).tap();
    await browser.locator(`a[href="${URL}"]`).last().hover();
    const card = screen.getByText("Edited README via GitHub", { exact: true });
    await card.waitFor({ timeout: 5_000 }).catch(() => undefined);
    await app.screenshot("hovered-pull-request-link");
    await expect(card, "the hover card shows the pull request").toBeVisible();
  },
);
