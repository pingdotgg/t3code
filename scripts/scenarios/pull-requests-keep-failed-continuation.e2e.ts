/// <reference lib="dom" />
import type { ProjectId } from "@dume/contracts/baseSchemas";
import type { PullRequestListInput, PullRequestListResult } from "@dume/contracts/pullRequest";
import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, test, WEB } from "./dume.ts";

test(
  "Loading more pull requests keeps a failed environment available for retry",
  WEB,
  async ({ dume, app, screen, browser }) => {
    await dume.project("demo");
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      await makeState(SECOND_HOME).state.project("remote-demo");
      await browser.addInitScript((remoteHost) => {
        let remoteAvailable = false;
        document.addEventListener("restore-pull-request-listing", () => {
          remoteAvailable = true;
        });
        const date = "2026-10-01T00:00:00.000Z";
        const provider = "github" as PullRequestListResult["providers"][number]["kind"];
        const list = (remote: boolean, page: number, partition: boolean): PullRequestListResult => {
          const repository = remote ? "example/remote-demo" : "example/demo";
          const projectTitle = remote ? "remote-demo" : "demo";
          const projectId = projectTitle as ProjectId;
          const number = (remote ? 200 : 100) - page;
          const title = remote
            ? ["Linked pull request", "Older linked pull request"][page]!
            : ["Local pull request", "Older local pull request", "Oldest local pull request"][
                page
              ]!;
          const hasMore = !partition && page < (remote ? 1 : 2);
          return {
            entries: partition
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
                    url: "https://github.com/" + repository + "/pull/" + number,
                    author: null,
                    headBranch: "review-" + number,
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
            errors: [],
            nextCursors: hasMore ? { ["github.com " + repository]: String(page + 1) } : {},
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
            truncated: hasMore,
          };
        };
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            id: string;
            tag: string;
            payload: PullRequestListInput;
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (request?._tag !== "Request" || request.tag !== "pullRequests.list")
            return send.call(this, data);
          const remote = new URL(this.url).host === remoteHost;
          const page = Number(Object.values(request.payload.cursors ?? {})[0] ?? 0);
          const exit =
            remote && page > 0 && !remoteAvailable
              ? {
                  _tag: "Failure",
                  cause: [
                    {
                      _tag: "Fail",
                      error: {
                        _tag: "PullRequestOperationError",
                        operation: "list",
                        detail: "The linked environment could not load older pull requests.",
                      },
                    },
                  ],
                }
              : {
                  _tag: "Success",
                  value: list(
                    remote,
                    page,
                    request.payload.involvement !== undefined &&
                      request.payload.involvement !== "all",
                  ),
                };
          queueMicrotask(() =>
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }),
              }),
            ),
          );
        };
      }, new URL(host).host);

      await dume.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("heading", "Backend added", { exact: true }).waitFor();
      await app.open("/pull-requests");

      await screen.getByText("Local pull request", { exact: true }).waitFor();
      await screen.getByText("Linked pull request", { exact: true }).waitFor();
      const loadMore = screen.getByRole("button", "Load more pull requests", { exact: true });
      const retry = screen.getByRole("button", "Retry", { exact: true });
      await loadMore.tap();
      await screen.getByText("Older local pull request", { exact: true }).waitFor();
      await retry.waitFor();
      await expect(loadMore).toBeEnabled();
      await loadMore.tap();
      await screen.getByText("Oldest local pull request", { exact: true }).waitFor();
      await browser.evaluate(() => {
        document.dispatchEvent(new Event("restore-pull-request-listing"));
        return null;
      });
      try {
        await expect(retry).toBeVisible();
        await retry.tap();
        await expect(screen.getByText("Older linked pull request", { exact: true })).toBeVisible();
      } finally {
        await app.screenshot("pull-request-list-after-load-more");
      }
    } finally {
      await server.stop();
    }
  },
);
