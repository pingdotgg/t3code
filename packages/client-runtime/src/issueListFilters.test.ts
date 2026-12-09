import { expect, it } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import { IssueListInput } from "@t2code/contracts/issue";
import { EnvironmentId, ProjectId } from "@t2code/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { issueProjectChoiceKey, issueProjectChoices, issueSearchQuery, unofferedIssueFilters } from "./issueList.ts";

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
