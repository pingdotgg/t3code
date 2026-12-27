import { describe, expect, it } from "@effect/vitest";
import type { IssueTemplate } from "@t3tools/contracts/issue";

import {
  applyIssueTemplateToDraft,
  EMPTY_ISSUE_DRAFT,
  issueDraftProblem,
  issueTemplateDiscardsBody,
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
