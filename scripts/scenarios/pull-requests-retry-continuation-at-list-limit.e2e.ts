/// <reference lib="dom" />
import type { PullRequestListInput, PullRequestListResult, ProjectId } from "@t3tools/contracts";
import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, test, WEB } from "./t3.ts";

test(
  "Load more retries the failed pull request page at the list limit",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("large-demo");
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      await makeState(SECOND_HOME).state.project("remote-demo");
      await browser.addInitScript((remoteHost) => {
        let recovered = false;
        document.addEventListener("restore-older-pull-requests", () => {
          recovered = true;
        });

        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            tag: string;
            id: string;
            payload: PullRequestListInput;
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request" || request.tag !== "pullRequests.list") {
            return send.call(this, data);
          }

          const remote = new URL(this.url).host === remoteHost;
          const projectTitle = remote ? "remote-demo" : "large-demo";
          const projectId = projectTitle as ProjectId;
          const repository = `example/${projectTitle}`;
          const date = "2026-10-01T00:00:00.000Z";
          const provider = "github" as PullRequestListResult["providers"][number]["kind"];
          const { cursors, limit = 99, involvement } = request.payload;
          const partition = involvement !== undefined && involvement !== "all";
          const continuing = remote && cursors !== undefined;
          const cursor = `${date}|1|2`;
          const repeated =
            limit === 500 &&
            JSON.stringify(cursors) === JSON.stringify({ [`github.com ${repository}`]: cursor });
          const failed = continuing && !(recovered && repeated);
          const number = remote ? (continuing ? 1 : 2) : limit;
          const title = remote
            ? continuing
              ? "Recovered older pull request"
              : "Linked pull request"
            : `Local listing at ${limit}`;
          const value: PullRequestListResult = {
            entries:
              failed || partition
                ? []
                : [
                    {
                      provider,
                      host: "github.com",
                      repository,
                      projectId,
                      projectTitle,
                      number,
                      title,
                      url: `https://github.com/${repository}/pull/${number}`,
                      author: null,
                      headBranch: `review-${number}`,
                      baseBranch: "main",
                      state: "open",
                      isDraft: false,
                      mergeability: "unknown",
                      additions: 0,
                      deletions: 0,
                      createdAt: date,
                      updatedAt: date,
                      viewerReviewRequested: false,
                      labels: [],
                    },
                  ],
            errors: failed ? [{ projectId, projectTitle, message: "Temporarily unavailable" }] : [],
            nextCursors:
              remote && !partition && (!continuing || failed)
                ? { [`github.com ${repository}`]: cursor }
                : {},
            viewers: {},
            providers: [
              {
                host: "github.com",
                kind: provider,
                searchesOnHost: true,
                projectCount: 1,
                configured: true,
                detail: null,
              },
            ],
            truncated: !partition && (!remote || !continuing || failed),
          };
          queueMicrotask(() =>
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  _tag: "Exit",
                  requestId: request.id,
                  exit: { _tag: "Success", value },
                }),
              }),
            ),
          );
        };
      }, new URL(host).host);

      await t3.open("/settings/connections");
      await screen
        .getByRole("button", "Add environment", { exact: true })
        .tap({ timeout: 120_000 });
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("heading", "Backend added", { exact: true }).waitFor();
      await app.open("/pull-requests");

      await screen.getByText("Local listing at 99", { exact: true }).waitFor();
      await screen.getByText("Linked pull request", { exact: true }).waitFor();
      const more = screen.getByRole("button", "Load more pull requests", { exact: true });
      for (const limit of [198, 297, 396, 495, 500]) {
        await more.tap();
        await screen.getByText(`Local listing at ${limit}`, { exact: true }).waitFor();
      }

      await browser.evaluate(() => {
        document.dispatchEvent(new Event("restore-older-pull-requests"));
        return null;
      });
      await more.tap();
      try {
        await expect(
          screen.getByText("Recovered older pull request", { exact: true }),
        ).toBeVisible();
      } finally {
        await app.screenshot("pull-request-list-at-limit");
      }
    } finally {
      await server.stop();
    }
  },
);
