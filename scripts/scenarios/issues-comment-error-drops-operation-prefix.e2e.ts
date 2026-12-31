/// <reference lib="dom" />
import type { IssueDetail, IssueRef } from "@dume/contracts/issue";
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A refused issue comment shows the tracker's reason without the operation prefix",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request: { _tag: string; id: string; tag: string; payload: IssueRef } | null =
          typeof data === "string" ? JSON.parse(data) : null;
        if (
          request?._tag !== "Request" ||
          (request.tag !== "issues.detail" && request.tag !== "issues.comment")
        )
          return send.call(this, data);
        const reply = (exit: unknown) =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }),
            }),
          );
        if (request.tag === "issues.comment") {
          queueMicrotask(() =>
            reply({
              _tag: "Failure",
              cause: [
                {
                  _tag: "Fail",
                  error: {
                    _tag: "IssueOperationError",
                    operation: "comment",
                    detail: "Comments are locked on this issue.",
                  },
                },
              ],
            }),
          );
          return;
        }
        const { projectId, tracker, scope, key } = request.payload;
        const detail: IssueDetail = {
          projectId,
          tracker,
          scope,
          key,
          host: "github.com",
          displayKey: "#42",
          projectTitle: "demo",
          title: "Locked issue",
          body: "",
          url: "https://github.com/example/demo/issues/42",
          author: null,
          state: { category: "open", name: "Open" },
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          closedAt: null,
          assignees: [],
          labels: [],
          commentCount: 0,
          writable: true,
          capabilities: {
            create: false,
            edit: false,
            comment: true,
            labels: false,
            assignees: false,
            reactions: false,
            templates: false,
            linkedPullRequests: false,
            events: false,
            search: true,
          },
          viewerPermissions: {
            setState: false,
            comment: true,
            edit: false,
            labels: false,
            assignees: false,
          },
          states: [],
          viewer: null,
          comments: [],
          commentsCursor: null,
          events: [],
          linkedPullRequests: [],
        };
        queueMicrotask(() => reply({ _tag: "Success", value: detail }));
      };
    });

    await dume.open("/issues?selectedProjectId=demo&tracker=github&scope=example/demo&key=42");
    await screen.getByRole("textbox", "Add a comment", { exact: true }).fill("Please reopen");
    await screen.getByRole("button", "Comment", { exact: true }).tap();
    await screen.getByText("The comment could not be posted", { exact: true }).waitFor();
    await app.screenshot("after-refused-comment");
    await expect(
      screen.getByText("Comments are locked on this issue.", { exact: true }),
    ).toBeVisible();
  },
);
