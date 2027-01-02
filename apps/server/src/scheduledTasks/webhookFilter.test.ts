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

  it("compares a JSON integer above 2^53 by its exact digits", () => {
    const request = {
      ...issueComment,
      bodyText: '{"id":9007199254740993,"ids":[9007199254740993]}',
    };
    assert.isNull(
      findFailedWebhookFilter(
        [
          { path: "body.id", op: "equals", value: "9007199254740993" },
          { path: "body.ids[]", op: "in", value: ["9007199254740993"] },
        ],
        request,
      ),
    );
  });

  it("trims whitespace around path separators", () => {
    assert.isNull(
      findFailedWebhookFilter(
        [
          { path: "body. action", op: "equals", value: "created" },
          { path: "body. issue.labels[].name", op: "exists" },
        ],
        issueComment,
      ),
    );
  });
});
