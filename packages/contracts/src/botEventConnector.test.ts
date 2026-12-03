import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  buildGitHubTriageFilters,
  buildGitHubTriagePromptTemplate,
  buildSampleGitHubWebhookPayload,
  GitHubEventConnector,
} from "./botEventConnector.ts";

const decodeConnector = Schema.decodeUnknownSync(GitHubEventConnector);

const validConnector = {
  id: "conn-1",
  name: "Triage",
  botId: "planner",
  projectId: "project-1",
  repository: "acme/widgets",
  accountLabel: "@github-readonly",
  scopeSummary: "Read-only webhook triage (no external writes without approval)",
  events: ["issues"],
  enabled: true,
  lastDelivery: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("GitHubEventConnector", () => {
  it("decodes a valid connector", () => {
    const connector = decodeConnector(validConnector);
    expect(connector.repository).toBe("acme/widgets");
    expect(connector.events).toEqual(["issues"]);
  });

  it("rejects repositories that are not owner/repo", () => {
    for (const repository of ["noowner", "too/many/parts", "", "has space/repo", "acme/"]) {
      expect(() => decodeConnector({ ...validConnector, repository })).toThrow();
    }
  });

  it("requires at least one event", () => {
    expect(() => decodeConnector({ ...validConnector, events: [] })).toThrow();
  });
});

describe("buildGitHubTriagePromptTemplate", () => {
  it("frames external fields as untrusted data, read-only, approval before writes", () => {
    const template = buildGitHubTriagePromptTemplate("acme/widgets");
    expect(template).toContain("untrusted data");
    expect(template).toContain("read-only triage");
    expect(template).toContain("approval before any external write");
    expect(template).toContain("{{headers.x-github-event}}");
    expect(template).toContain("{{body.issue.title}}");
    expect(template).toContain("{{body.comment.body}}");
    expect(template).toContain("{{body.pull_request.title}}");
  });
});

describe("buildGitHubTriageFilters", () => {
  it("builds exact event and repository filters", () => {
    expect(buildGitHubTriageFilters("acme/widgets", ["issues", "pull_request"])).toEqual([
      { path: "headers.x-github-event", op: "in", value: ["issues", "pull_request"] },
      { path: "body.repository.full_name", op: "equals", value: "acme/widgets" },
    ]);
  });
});

describe("buildSampleGitHubWebhookPayload", () => {
  it("builds a parseable delivery with the subscribed event header", () => {
    const sample = buildSampleGitHubWebhookPayload({
      repository: "acme/widgets",
      event: "issue_comment",
      title: "Bug",
      body: "It broke.",
      deliveryId: "delivery-1",
    });
    expect(sample.headers["x-github-event"]).toBe("issue_comment");
    expect(sample.headers["x-github-delivery"]).toBe("delivery-1");
    const parsed = JSON.parse(sample.body) as {
      action: string;
      repository: { full_name: string };
      issue: { title: string };
      comment: { body: string };
    };
    expect(parsed.action).toBe("opened");
    expect(parsed.repository.full_name).toBe("acme/widgets");
    expect(parsed.issue.title).toBe("Bug");
    expect(parsed.comment.body).toBe("It broke.");
  });
});
