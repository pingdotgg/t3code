/// <reference lib="dom" />
import type { ProjectId } from "@dume/contracts/baseSchemas";
import type { IssueListInput, IssueListResult, IssueTrackerKind } from "@dume/contracts/issue";
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A late Load more response does not restore rows removed by Refresh",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    await browser.addInitScript(() => {
      const cursorKey = "github.com example/demo";
      let refreshed = false;
      let releaseLoadMore: (() => void) | undefined;
      Object.assign(window, {
        releaseStaleIssuePage: () => releaseLoadMore?.(),
      });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request: { _tag: string; id: string; tag: string; payload: IssueListInput } | null =
          typeof data === "string" ? JSON.parse(data) : null;
        if (request?._tag !== "Request" || request.tag !== "issues.list") {
          return send.call(this, data);
        }
        const reply = (key: string, title: string, next?: string) => {
          const result: IssueListResult = {
            viewers: {},
            trackers: [
              {
                tracker: "github" as IssueTrackerKind,
                host: "github.com",
                projectCount: 1,
                configured: true,
                capabilities: null,
                detail: null,
              },
            ],
            errors: [],
            entries: [
              {
                tracker: "github" as IssueTrackerKind,
                host: "github.com",
                scope: "example/demo",
                key,
                displayKey: `#${key}`,
                title,
                url: `https://github.com/example/demo/issues/${key}`,
                projectId: "demo" as ProjectId,
                projectTitle: "demo",
                state: { category: "open", name: "Open" },
                createdAt: "2026-10-01T00:00:00.000Z",
                updatedAt: `2026-10-0${key}T00:00:00.000Z`,
                closedAt: null,
                author: null,
                assignees: [],
                labels: [],
                commentCount: 0,
              },
            ],
            nextCursors: next === undefined ? {} : { [cursorKey]: next },
          };
          queueMicrotask(() =>
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  _tag: "Exit",
                  requestId: request.id,
                  exit: { _tag: "Success", value: result },
                }),
              }),
            ),
          );
        };
        const cursor = request.payload.cursors?.[cursorKey];
        switch (cursor) {
          case "old-2":
            reply("3", "Older issue", "old-3");
            return;
          case "old-3":
            releaseLoadMore = () => reply("1", "Delayed earlier issue", "old-4");
            return;
          case "new-2":
            reply("3", "Older issue after refresh", "new-3");
            return;
          case "new-3":
            // The second continuation of the new list is still in flight.
            return;
        }
        refreshed ||= request.payload.refresh === true;
        if (refreshed) reply("5", "Newest issue after refresh", "new-2");
        else reply("4", "Issue closed during refresh", "old-2");
      };
    });

    await dume.open("/issues");
    const loadMore = screen.getByRole("button", "Load more", { exact: true });
    await loadMore.tap();
    await screen.getByText("Older issue", { exact: true }).waitFor();
    await loadMore.tap();
    await screen.getByRole("button", "Loading…", { exact: true }).waitFor();
    await screen.getByRole("button", "Refresh issues", { exact: true }).tap();
    await screen.getByText("Older issue after refresh", { exact: true }).waitFor();

    await browser.evaluate(() => {
      (window as unknown as { releaseStaleIssuePage: () => void }).releaseStaleIssuePage();
      return null;
    });
    await loadMore.waitFor();
    await app.screenshot("issues-after-late-page");
    expect(await screen.getByText("Issue closed during refresh", { exact: true }).count()).toBe(0);
    expect(await screen.getByText("Delayed earlier issue", { exact: true }).count()).toBe(0);
    expect(await screen.getByText("Newest issue after refresh", { exact: true }).count()).toBe(1);
    expect(await screen.getByText("Older issue after refresh", { exact: true }).count()).toBe(1);
  },
);
