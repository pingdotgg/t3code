import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type IssueCapabilities,
  type IssueListResult,
  type IssueTemplate,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";

import {
  applyIssueTemplateToDraft,
  EMPTY_ISSUE_DRAFT,
  issueDraftProblem,
  issueTemplateDiscardsBody,
  newIssueScopes,
  toggleIssueDraftLabel,
} from "./cabricodeIssueComposer.ts";

const template = (fields: Partial<IssueTemplate>): IssueTemplate => ({
  key: "bug",
  name: "Bug",
  about: "",
  title: "Bug: ",
  body: "Steps",
  labels: ["bug"],
  assignees: [],
  ...fields,
});
const bug = template({});
const feature = template({ key: "feature", title: "Feature: ", body: "Why", labels: ["idea"] });

describe("applyIssueTemplateToDraft", () => {
  it("swaps one template for another and keeps what someone added", () => {
    const typed = { ...applyIssueTemplateToDraft(EMPTY_ISSUE_DRAFT, bug), title: "Bug: Login" };
    const draft = toggleIssueDraftLabel(typed, "urgent");
    expect(draft).toMatchObject({ body: "Steps", labels: ["bug", "urgent"] });
    expect(applyIssueTemplateToDraft(draft, feature)).toEqual({
      title: "Feature: Login",
      body: "Why",
      labels: ["urgent", "idea"],
      assignees: [],
      template: feature,
    });
    // Choosing it twice changes nothing.
    const once = applyIssueTemplateToDraft(EMPTY_ISSUE_DRAFT, bug);
    expect(applyIssueTemplateToDraft(once, bug)).toEqual(once);
  });

  it("goes back to a blank issue without the template's own parts", () => {
    const draft = applyIssueTemplateToDraft(EMPTY_ISSUE_DRAFT, bug);
    expect(applyIssueTemplateToDraft(draft, null)).toEqual(EMPTY_ISSUE_DRAFT);
    expect(applyIssueTemplateToDraft({ ...draft, title: "Login" }, null).title).toBe("Login");
  });

  it("warns only before a typed body is lost", () => {
    const draft = applyIssueTemplateToDraft(EMPTY_ISSUE_DRAFT, bug);
    expect(issueTemplateDiscardsBody(EMPTY_ISSUE_DRAFT)).toBe(false);
    expect(issueTemplateDiscardsBody(draft)).toBe(false);
    expect(issueTemplateDiscardsBody({ ...draft, body: "Steps: open it" })).toBe(true);
  });
});

it("toggles a label whatever its letter case", () => {
  const draft = applyIssueTemplateToDraft(EMPTY_ISSUE_DRAFT, bug);
  expect(toggleIssueDraftLabel(draft, "BUG").labels).toEqual([]);
});

it("names what keeps a draft from being sent", () => {
  const draft = { ...applyIssueTemplateToDraft(EMPTY_ISSUE_DRAFT, bug), title: "Bug: Login" };
  expect(issueDraftProblem(draft)).toBeNull();
  expect(issueDraftProblem({ ...draft, title: "  " })).toBe("title-missing");
  expect(issueDraftProblem({ ...draft, title: "Bug:" })).toBe("title-missing");
  expect(issueDraftProblem({ ...draft, title: "x".repeat(1_025) })).toBe("title-too-long");
  expect(issueDraftProblem({ ...draft, body: "x".repeat(65_537) })).toBe("body-too-long");
  const names = Array.from({ length: 51 }, (_, index) => `label-${index}`);
  expect(issueDraftProblem({ ...draft, labels: names })).toBe("too-many-labels");
  expect(issueDraftProblem({ ...draft, assignees: names })).toBe("too-many-assignees");
});

const environmentId = EnvironmentId.make("env-1");
const capabilities: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: false,
  events: false,
  search: false,
};

const tracker = (kind: string, host: string, create: boolean) => ({
  tracker: IssueTrackerKind.make(kind),
  host,
  projectCount: 1,
  configured: true,
  capabilities: { ...capabilities, create },
  detail: null,
});
const scope = (kind: string, host: string, name: string) => ({
  projectId: ProjectId.make("project-1"),
  tracker: IssueTrackerKind.make(kind),
  host,
  scope: name,
});

it("offers only the scopes whose own host's tracker takes new issues", () => {
  const listing: IssueListResult = {
    viewers: {},
    errors: [],
    entries: [],
    nextCursors: {},
    trackers: [
      tracker("linear", "linear.app", false),
      tracker("gitlab", "gitlab.com", false),
      tracker("gitlab", "git.example.com", true),
    ],
    scopes: [
      scope("linear", "linear.app", "ENG"),
      scope("gitlab", "gitlab.com", "public/repo"),
      scope("gitlab", "git.example.com", "team/repo"),
    ],
  };
  expect(newIssueScopes([[environmentId, listing]], [])).toEqual([
    expect.objectContaining({
      environmentId,
      input: scope("gitlab", "git.example.com", "team/repo"),
    }),
  ]);
});
