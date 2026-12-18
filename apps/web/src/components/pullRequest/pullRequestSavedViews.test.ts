import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  pullRequestListPreferences,
  type PullRequestListPreferences,
} from "./pullRequestListPreferences";
import { pullRequestSavedViewPatch } from "./pullRequestSavedViews";

const preferences = {
  involvement: "reviewing",
  state: "open",
  environmentId: EnvironmentId.make("remote"),
  projectId: ProjectId.make("project"),
  host: "github.example.com",
  q: "label:bug authentication",
  draft: "hide",
  review: "review-required",
  checks: "passing",
  author: "me",
  labels: ["bug", "priority"],
  sort: "updated",
} as const satisfies PullRequestListPreferences;

describe("saved PR views", () => {
  it("replaces all filters while preserving the selected PR", () => {
    const current = {
      ...preferences,
      projectScopes: [
        { projectId: ProjectId.make("api"), environmentId: EnvironmentId.make("remote") },
        { projectId: ProjectId.make("web"), environmentId: EnvironmentId.make("remote") },
      ],
      repository: "org/repo",
      number: 42,
      selectedHost: "github.com",
      selectedEnvironmentId: EnvironmentId.make("other"),
      selectedProjectId: ProjectId.make("other"),
    };
    expect(pullRequestListPreferences(current).projectScopes).toEqual(current.projectScopes);
    expect(pullRequestSavedViewPatch(pullRequestListPreferences(current)).projectScopes).toEqual(
      current.projectScopes,
    );
    const restored = {
      ...current,
      ...pullRequestSavedViewPatch({ involvement: "all", state: "merged" }),
    };
    expect(pullRequestListPreferences(restored)).toEqual({ involvement: "all", state: "merged" });
    expect(restored).toMatchObject({
      repository: "org/repo",
      number: 42,
      selectedHost: "github.com",
      selectedEnvironmentId: "other",
      selectedProjectId: "other",
    });
  });
});
