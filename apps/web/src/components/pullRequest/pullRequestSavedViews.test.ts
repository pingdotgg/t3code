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
  it("matches case-only query and filter edits", () => {
    for (const [savedQuery, currentQuery] of [
      ["Fix Bug", "fix bug"],
      ["author:@me", "author:me"],
    ]) {
      const saved = {
        id: "view",
        name: "Fixes",
        preferences: pullRequestListPreferences({ ...preferences, q: savedQuery }),
      };
      expect(PULL_REQUEST_SAVED_VIEWS.matches(saved, { ...preferences, q: currentQuery })).toBe(
        true,
      );
    }
    expect(
      PULL_REQUEST_SAVED_VIEWS.matches(
        {
          id: "view",
          name: "Fixes",
          preferences: pullRequestListPreferences({
            ...preferences,
            author: "Alice",
          }),
        },
        { ...preferences, author: "alice" },
      ),
    ).toBe(true);
  });

  it("keeps label case changes modified", () => {
    const saved = {
      id: "view",
      name: "Docs",
      preferences: pullRequestListPreferences({ ...preferences, labels: ["Bug"] }),
    };
    expect(PULL_REQUEST_SAVED_VIEWS.matches(saved, { ...preferences, labels: ["bug"] })).toBe(
      false,
    );
  });

  it("keeps accent changes in the query modified", () => {
    const saved = {
      id: "view",
      name: "Spanish",
      preferences: pullRequestListPreferences({ ...preferences, q: "espanol" }),
    };
    expect(PULL_REQUEST_SAVED_VIEWS.matches(saved, { ...preferences, q: "español" })).toBe(false);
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
