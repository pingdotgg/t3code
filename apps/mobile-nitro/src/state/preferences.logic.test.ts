import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import {
  decodePreferences,
  DEFAULT_PREFERENCES,
  encodePreferences,
  resolveAppearance,
} from "./preferences.logic.ts";

describe("decodePreferences", () => {
  it("defaults a missing or unreadable file", () => {
    expect(DEFAULT_PREFERENCES.streamingHapticsEnabled).toBe(false);
    expect(DEFAULT_PREFERENCES.resizeImageAttachments).toBe(true);
    expect(decodePreferences(undefined)).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences(JSON.stringify({})).streamingHapticsEnabled).toBe(false);
    // A file that exists but cannot be read may hold an opt-out, so telemetry reads Off.
    const unreadable = { ...DEFAULT_PREFERENCES, telemetryTier: "off" };
    expect(decodePreferences("{not json")).toEqual(unreadable);
    expect(decodePreferences("[1,2]")).toEqual(unreadable);
    expect(decodePreferences("")).toEqual(unreadable);
  });

  it("keeps valid fields and defaults invalid ones", () => {
    expect(
      decodePreferences(
        JSON.stringify({
          theme: "dark",
          followUpBehavior: "later",
          projectGroupingMode: "separate",
          toolCallVisibility: "zen",
          baseFontSize: 99,
          codeWordBreak: true,
          usageLimitsShowUsed: true,
        }),
      ),
    ).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: "dark",
      followUpBehavior: "steer",
      projectGroupingMode: "separate",
      toolCallVisibility: "zen",
      baseFontSize: 22,
      codeWordBreak: true,
      usageLimitsShowUsed: true,
    });
  });

  it("never reads an opt-out as the default telemetry level", () => {
    const tierOf = (saved: object) => decodePreferences(JSON.stringify(saved)).telemetryTier;
    expect(tierOf({})).toBe("minimal");
    // The switch from before the three levels.
    expect(tierOf({ connectionTracesEnabled: false })).toBe("off");
    expect(tierOf({ connectionTracesEnabled: false, telemetryTier: "full" })).toBe("full");
    expect(tierOf({ telemetryTier: "none" })).toBe("off");
  });

  it("round-trips what it writes", () => {
    const preferences = {
      language: "de",
      theme: "light",
      lightThemeId: "grove",
      darkThemeId: "material-you",
      toolCallVisibility: "hideSuccessful",
      fontId: "dm-sans",
      monoFontId: "meslo",
      baseFontSize: 18,
      codeFontSize: 14,
      codeWordBreak: true,
      terminalFontSize: 12.5,
      followUpBehavior: "queue",
      reviewDefaultSection: "latest-turn",
      composerEnterBehavior: "newline",
      projectGroupingMode: "repository_path",
      sidebarThreadGroupTint: true,
      threadListFilters: { environmentId: null, projectKey: "repo:github.com/t3/code" },
      threadSearchHistory: ["flaky deploy", "sidebar"],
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
        {
          id: "view-3",
          name: "Project bugs",
          query: "",
          state: "open",
          involvement: "all",
          sort: "updated",
          labels: [],
          assignee: null,
          projectId: ProjectId.make("proj-1"),
          projectEnvironmentId: EnvironmentId.make("env-1"),
        },
      ],
      workingShelfEnabled: false,
      boringSidebarEnabled: true,
      labsWarningAccepted: true,
      useLastProjectForNewThreads: false,
      lastThreadProject: { environmentId: "env-1", projectId: "proj-1" },
      navigationTabOrder: ["threads", "issues", "pullRequests", "usage"],
      hiddenNavigationTabs: ["usage"],
      threadSwipes: { full: "pin", secondary: "copy-thread" },
      threadRowLayout: {
        top: ["projectIcon", "title:truncate", "time"],
        middle: [],
        bottom: ["branch:compact", "spacer", "agents"],
        hidden: ["projectName", "environment:wide", "pullRequest", "issues", "subagents"],
        keep: [],
      },
      threadRowLayoutSetAt: "2026-11-30T10:00:00.000Z",
      connectionTracesEnabled: false,
      telemetryTier: "full",
      telemetryTierUpdatedAt: "2026-12-08T00:00:00.000Z",
      threadListWorkingShelfExpanded: true,
      threadListCollapsedProjectFolders: ["repo:github.com/t3/code"],
      threadListToggledGroups: ["group-1", "settled:group-2"],
      threadListSnoozedShelfExpanded: true,
      threadListSettledShelfExpanded: false,
      connectOnboardingOptOutAccounts: ["user_1"],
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
      dictationEnabled: false,
      rawAudioEnabled: true,
      liveActivitiesEnabled: false,
      notificationsOnlyWhenNeeded: true,
      streamingHapticsEnabled: true,
      resizeImageAttachments: false,
      openThreadsAtLastUserMessage: true,
      usageLimitsShowUsed: true,
    } as const;
    expect(decodePreferences(encodePreferences(preferences))).toEqual(preferences);
  });
});

describe("appearance helpers", () => {
  it("derives code and terminal sizes from baseFontSize when custom sizes are unset", () => {
    expect(
      resolveAppearance({
        baseFontSize: 16,
        codeFontSize: null,
        terminalFontSize: null,
        codeWordBreak: false,
      }),
    ).toEqual({
      baseFontSize: 16,
      codeFontSize: 12,
      terminalFontSize: 10.5,
      codeWordBreak: false,
      isCodeFontSizeCustom: false,
      isTerminalFontSizeCustom: false,
    });

    expect(
      resolveAppearance({
        baseFontSize: 20,
        codeFontSize: null,
        terminalFontSize: null,
        codeWordBreak: true,
      }),
    ).toEqual({
      baseFontSize: 20,
      codeFontSize: 15,
      terminalFontSize: 13,
      codeWordBreak: true,
      isCodeFontSizeCustom: false,
      isTerminalFontSizeCustom: false,
    });
  });
});
