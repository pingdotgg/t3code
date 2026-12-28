/// <reference lib="dom" />
import type { Browser } from "@e2e-dev/web";
import type { IssueDetail, IssueRef } from "@t3tools/contracts/issue";

export async function stubIssueDetail(browser: Browser, closedKeys: string[] = []) {
  await browser.addInitScript((closedKeys: string[]) => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      const request: { _tag: string; id: string; tag: string; payload: IssueRef } | null =
        typeof data === "string" ? JSON.parse(data) : null;
      if (request?._tag !== "Request" || request.tag !== "issues.detail")
        return send.call(this, data);
      const reply = (exit: unknown) =>
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }),
          }),
        );
      const { projectId, tracker, scope, key } = request.payload;
      const detail: IssueDetail = {
        projectId,
        tracker,
        scope,
        key,
        host: "github.com",
        displayKey: `#${key}`,
        projectTitle: "demo",
        title: "Publish the release notes",
        body: "Check the release notes.",
        url: "https://github.com/example/demo/issues/42",
        author: null,
        state: closedKeys.includes(key)
          ? { category: "closed", name: "Closed", closeReason: "completed" }
          : { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        assignees: [],
        labels: [],
        commentCount: 0,
        writable: false,
        capabilities: {
          create: false,
          edit: false,
          comment: false,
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
          comment: false,
          edit: false,
          assignees: false,
          labels: false,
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
  }, closedKeys);
}
