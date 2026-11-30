import { describe, expect, it } from "vite-plus/test";

import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { issueListPreferences, IssueListPreferencesSchema } from "./issueListPreferences";
import { issueViewMatches } from "./issueSavedViews";

const decodePreferences = Schema.decodeOption(IssueListPreferencesSchema);

const preferences = {
  who: "assigned",
  status: "open",
  hideProjects: [
    [EnvironmentId.make("env-1"), ProjectId.make("project-1")],
    [EnvironmentId.make("env-1"), ProjectId.make("project-2")],
  ],
  host: "github.com",
  q: "crash",
  label: ["bug", "priority"],
  assignee: "octocat",
  order: "created",
} as const;
const view = { id: "mine", name: "Issues Assigned to Me", preferences };

describe("saved issue views", () => {
  it("matches regardless of label order", () => {
    expect(issueViewMatches(view, { ...preferences, label: ["priority", "bug"], q: "crash" })).toBe(
      true,
    );
    expect(issueViewMatches(view, { ...preferences, assignee: undefined })).toBe(false);
    expect(issueViewMatches(view, { ...preferences, label: ["bug"] })).toBe(false);
    expect(
      issueViewMatches(view, {
        ...preferences,
        hideProjects: preferences.hideProjects.toReversed(),
      }),
    ).toBe(true);
    expect(issueViewMatches(view, { ...preferences, hideProjects: undefined })).toBe(false);
  });

  it("keeps a selection of every project within what it reads back", () => {
    const many = Array.from(
      { length: 1_001 },
      (_, index) => [EnvironmentId.make("env-1"), ProjectId.make(`project-${index}`)] as const,
    );
    const stored = issueListPreferences({ ...preferences, hideProjects: many });
    const restored = decodePreferences(stored);
    expect(restored._tag === "Some" && restored.value.hideProjects).toEqual(many.slice(0, 1_000));
  });

  // regression: a pasted search over 200 characters reset every remembered filter
  it("keeps every filter when long text is remembered", () => {
    const [long, kept] = [`${"a".repeat(199)}${"😀".repeat(30)}`, "a".repeat(199)];
    const [longQuery, keptQuery] = [`${"a".repeat(499)}${"😀".repeat(5)}`, "a".repeat(499)];
    const label = Array.from({ length: 21 }, (_, index) => `label-${index}`);
    const text = (value: string) => ({ host: value, q: value, assignee: value });
    const stored = issueListPreferences({
      ...preferences,
      ...text(long),
      rawQuery: `  ${longQuery} `,
      label: [long, ...label],
    });
    const restored = decodePreferences(stored);
    const expected = {
      ...preferences,
      ...text(kept),
      rawQuery: keptQuery,
      label: [kept, ...label.slice(0, 19)],
    };
    expect(restored._tag === "Some" && restored.value).toEqual(expected);

    const rawView = {
      id: "gh-mine",
      name: "Mine",
      preferences: {
        who: "all" as const,
        status: "open" as const,
        rawQuery: "is:issue user:octocat",
      },
    };
    expect(
      issueViewMatches(rawView, { who: "all", status: "open", rawQuery: "is:issue user:octocat" }),
    ).toBe(true);
    expect(
      issueViewMatches(rawView, {
        ...preferences,
        host: undefined,
        order: undefined,
        rawQuery: "is:issue user:octocat",
      }),
    ).toBe(true);
    expect(
      issueViewMatches(rawView, { who: "all", status: "open", rawQuery: "is:issue org:acme" }),
    ).toBe(false);
  });
});
