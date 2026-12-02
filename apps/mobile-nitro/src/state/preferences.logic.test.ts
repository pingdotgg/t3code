import { describe, expect, it } from "@effect/vitest";

import { decodePreferences, DEFAULT_PREFERENCES, encodePreferences } from "./preferences.logic.ts";

describe("decodePreferences", () => {
  it("defaults a missing or unreadable file", () => {
    expect(decodePreferences(undefined)).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences("{not json")).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences("[1,2]")).toEqual(DEFAULT_PREFERENCES);
  });

  it("keeps valid fields and defaults invalid ones", () => {
    expect(
      decodePreferences(
        JSON.stringify({
          theme: "dark",
          followUpBehavior: "later",
          projectGroupingMode: "separate",
        }),
      ),
    ).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: "dark",
      followUpBehavior: "steer",
      projectGroupingMode: "separate",
    });
  });

  it("round-trips what it writes", () => {
    const preferences = {
      language: "de",
      theme: "light",
      lightThemeId: "grove",
      darkThemeId: "ocean",
      followUpBehavior: "queue",
      composerEnterBehavior: "newline",
      projectGroupingMode: "repository_path",
      threadListFilters: { environmentId: null, projectKey: "repo:github.com/t3/code" },
      pullRequestListFilters: {
        environmentId: null,
        controls: { "": { state: "all", involvement: "authored", filters: {}, sort: "oldest" } },
      },
      pullRequestMergeMethod: "rebase",
      pullRequestSavedViews: [
        {
          id: "view-1",
          name: "Mine",
          environmentId: null,
          query: "label:bug",
          controls: { state: "open", involvement: "authored", filters: {}, sort: "updated" },
        },
      ],
      issueSavedViews: [
        {
          id: "view-2",
          name: "Assigned bugs",
          query: "",
          state: "open",
          involvement: "assigned",
          sort: "updated",
          labels: ["bug"],
          assignee: null,
        },
      ],
      workingShelfEnabled: false,
      threadListWorkingShelfExpanded: true,
      threadListSnoozedShelfExpanded: true,
      threadListSettledShelfExpanded: false,
      connectOnboardingOptOutAccounts: ["user_1"],
      terminalFontSize: 12.5,
      workflowQuestionKind: "approval",
      hostPressureDismissals: [
        {
          environmentId: "env-1",
          kind: "memory",
          since: null,
          until: 1_800_000_000_000,
        },
      ],
      connectDevicesSeenThrough: { "env-1": 1_750_000_000_000 },
      microphones: [{ kind: "bluetooth", uid: "bt-1", name: "AirPods Pro" }, { kind: "builtIn" }],
    } as const;
    expect(decodePreferences(encodePreferences(preferences))).toEqual(preferences);
  });
});
