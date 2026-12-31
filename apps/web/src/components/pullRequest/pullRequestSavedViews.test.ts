import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  pullRequestListPreferences,
  type PullRequestListPreferences,
} from "./pullRequestListPreferences";
import { PULL_REQUEST_SAVED_VIEWS, pullRequestSavedViewPatch } from "./pullRequestSavedViews";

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
  it("stays selected when only the case of the query and author changes", () => {
    const view = {
      id: "view",
      name: "Fixes",
      preferences: pullRequestListPreferences({ ...preferences, q: "Fix Bug", author: "Alice" }),
    };
    const current = { ...preferences, q: "fix bug", author: "alice" };
    expect(PULL_REQUEST_SAVED_VIEWS.matches(view, current)).toBe(true);
    expect(PULL_REQUEST_SAVED_VIEWS.matches(view, { ...current, q: "fix bugs" })).toBe(false);
  });

  it("replaces all filters while preserving the selected PR", () => {
    const current = {
      ...preferences,
      repository: "org/repo",
      number: 42,
      selectedHost: "github.com",
      selectedEnvironmentId: EnvironmentId.make("other"),
      selectedProjectId: ProjectId.make("other"),
    };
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
