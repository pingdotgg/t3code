import { expect, it } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueListInput } from "@t3tools/contracts/issue";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  distinctIssueFilterLabels,
  hasIssueFilterLabel,
  issueProjectChoiceKey,
  issueProjectChoices,
  issueSearchQuery,
  sameIssueFilterValue,
  toggleIssueFilterAssignee,
  toggleIssueFilterLabel,
  unofferedIssueFilters,
} from "./issueList.ts";

it("keeps the picks the listed scopes no longer offer", () => {
  const offered = { labels: [{ name: "bug" }], assignees: [{ login: "alice" }] };
  expect(
    unofferedIssueFilters(
      { labels: ["bug", "gone"], assignee: { login: "bob", name: "Bob" } },
      offered,
    ),
  ).toEqual({ labels: ["gone"], assignee: { login: "bob", name: "Bob" } });
  expect(
    unofferedIssueFilters({ labels: ["bug"], assignee: { login: "alice", name: null } }, offered),
  ).toEqual({ labels: [], assignee: null });
  expect(
    unofferedIssueFilters(
      { labels: ["Bug", "GONE", "gone"], assignee: { login: "Alice", name: "Alice" } },
      offered,
    ),
  ).toEqual({ labels: ["GONE"], assignee: null });
});

it("reconciles label and assignee toggles across casing differences", () => {
  expect(distinctIssueFilterLabels(["Bug", "bug", "Docs", "DOCS"])).toEqual(["Bug", "Docs"]);
  expect(hasIssueFilterLabel(["bug"], "Bug")).toBe(true);
  expect(sameIssueFilterValue("alice", "Alice")).toBe(true);

  expect(toggleIssueFilterLabel(["bug", "docs"], "Bug")).toEqual(["docs"]);
  expect(toggleIssueFilterLabel(["bug", "BUG", "docs"], "Bug", false)).toEqual(["docs"]);
  expect(toggleIssueFilterLabel(["bug"], "Bug", true)).toEqual(["Bug"]);
  expect(toggleIssueFilterLabel(["bug", "Bug"], "Docs", true)).toEqual(["bug", "Docs"]);

  const offered = [
    { login: "Alice", name: "Alice Smith" },
    { login: "Bob", name: null },
  ];
  expect(toggleIssueFilterAssignee({ login: "alice", name: null }, "Alice", offered)).toBeNull();
  expect(toggleIssueFilterAssignee({ login: "bob", name: null }, "Alice", offered)).toEqual({
    login: "Alice",
    name: "Alice Smith",
  });
  expect(toggleIssueFilterAssignee({ login: "ghost", name: "Ghost" }, "ghost", offered)).toBeNull();
});

it("searches a pasted wall of text by its start within the server's limit", () => {
  const decode = Schema.decodeUnknownExit(IssueListInput);
  const words = issueSearchQuery(`  ${"word ".repeat(60)}`);
  expect(words).toBe("word ".repeat(40).trim());
  expect(Exit.isSuccess(decode({ state: "open", query: words }))).toBe(true);
  expect(issueSearchQuery(`${"a".repeat(199)}😀 tail`)).toBe("a".repeat(199));
});

it("lists each issues-capable project separately, keeping scratch and selected projects", () => {
  const local = EnvironmentId.make("env-local");
  const remote = EnvironmentId.make("env-remote");
  const offline = EnvironmentId.make("env-offline");
  const projects = [
    {
      id: ProjectId.make("p1"),
      environmentId: local,
      title: "app",
      workspaceRoot: "/work/app-a",
      repositoryIdentity: { canonicalKey: "github.com/acme/app" },
    },
    {
      id: ProjectId.make("p2"),
      environmentId: local,
      title: "app",
      workspaceRoot: "/work/app-b",
      repositoryIdentity: { canonicalKey: "github.com/acme/app" },
    },
    {
      id: ProjectId.make("scratch"),
      environmentId: local,
      title: "No project",
      workspaceRoot: "/tmp/scratch",
      isScratch: true as const,
      repositoryIdentity: null,
    },
    {
      id: ProjectId.make("p3"),
      environmentId: remote,
      title: "api",
      workspaceRoot: "/srv/api",
      repositoryIdentity: null,
    },
    {
      id: ProjectId.make("p4"),
      environmentId: offline,
      title: "legacy",
      workspaceRoot: "/old/legacy",
      repositoryIdentity: null,
    },
  ];
  const labels = new Map([
    [local, "MacBook"],
    [remote, "Linux"],
    [offline, "Old"],
  ]);
  const choices = issueProjectChoices(projects, {
    environmentLabels: labels,
    servesIssues: (id) => id === local,
    selected: { environmentId: offline, projectId: ProjectId.make("p4") },
  });
  expect(choices.map((project) => [project.environmentId, project.id, project.title])).toEqual([
    [local, "p1", "app · MacBook · /work/app-a"],
    [local, "p2", "app · MacBook · /work/app-b"],
    [offline, "p4", "legacy"],
    [local, "scratch", "No project"],
  ]);
  expect(issueProjectChoiceKey(local, ProjectId.make("p1"))).toBe('["env-local","p1"]');
});
