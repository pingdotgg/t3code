import { assert, describe, it } from "@effect/vitest";

import { findFailedWebhookFilter } from "./webhookFilter.ts";
import type { WebhookRequest } from "./webhookTemplate.ts";

const issueComment: WebhookRequest = {
  method: "POST",
  path: "/api/hooks/task-1",
  query: "",
  headers: { "content-type": "application/json", "x-github-event": "issue_comment" },
  bodyText: JSON.stringify({
    action: "created",
    issue: { number: 7, labels: [{ name: "bug" }, { name: "needs more info" }], assignees: [] },
    comment: { user: { login: "reporter", type: "User" } },
  }),
};

describe("findFailedWebhookFilter", () => {
  it("matches a wildcard path when any element matches", () => {
    assert.isNull(
      findFailedWebhookFilter(
        [
          { path: "body.issue.labels[].name", op: "equals", value: "needs more info" },
          { path: "body.issue.labels[].name", op: "in", value: ["needs more info", "triage"] },
          { path: "body.issue.labels[].name", op: "startsWith", value: "needs" },
          { path: "body.issue.labels[].name", op: "exists" },
        ],
        issueComment,
      ),
    );
    assert.deepEqual(
      findFailedWebhookFilter(
        [{ path: "body.issue.labels[].name", op: "equals", value: "wontfix" }],
        issueComment,
      ),
      { index: 0, path: "body.issue.labels[].name" },
    );
  });

  it("reads a form field named with [] as one field", () => {
    assert.isNull(
      findFailedWebhookFilter([{ path: "body.tags[]", op: "equals", value: "urgent" }], {
        ...issueComment,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        bodyText: "tags[]=urgent",
      }),
    );
  });
});
