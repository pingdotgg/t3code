import { assert, it } from "vite-plus/test";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  ProjectId,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts";

import { issueLaunchProjectId } from "./IssueLaunchService.ts";

const jira = IssueTrackerKind.make("jira");
const project = (id: string) => ProjectId.make(id);
const existing = new Set(["reader", "bound", "picked"].map(project));
const bindings = new Map<ProjectId, IssueTrackerProjectBinding>([
  [project("deleted"), { tracker: jira, scope: "APP" }],
  [
    project("bound"),
    {
      tracker: jira,
      accountId: IssueTrackerAccountId.make("second"),
      scope: "OPS",
      additionalScopes: ["app"],
    },
  ],
]);
const issue = (tracker: string, scope = "APP") => ({
  tracker: IssueTrackerKind.make(tracker),
  scope,
  projectId: project("reader"),
});

it("launches where the issue's scope is bound, else its git host's project, else the fallback", () => {
  // A deleted project's binding is skipped; an added account's additional scope still counts.
  assert.strictEqual(
    issueLaunchProjectId({
      detail: issue("jira"),
      bindings,
      existing,
      fallback: project("picked"),
    }),
    "bound",
  );
  assert.strictEqual(
    issueLaunchProjectId({
      detail: issue("jira", "WEB"),
      bindings,
      existing,
      fallback: project("picked"),
    }),
    "picked",
  );
  assert.strictEqual(
    issueLaunchProjectId({
      detail: issue("github", "acme/app"),
      bindings,
      existing,
      fallback: project("picked"),
    }),
    "reader",
  );
  assert.strictEqual(
    issueLaunchProjectId({ detail: issue("jira", "WEB"), bindings, existing, fallback: undefined }),
    null,
  );
});
