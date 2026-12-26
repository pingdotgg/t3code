import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  decodePreferences,
  DEFAULT_PREFERENCES,
  encodePreferences,
  type Preferences,
  preferenceSaver,
  resolveAppearance,
} from "./preferences.logic.ts";

describe("preferenceSaver", () => {
  it("leaves the New project folder as it was when writing the pick fails", async () => {
    let current: Preferences = { ...DEFAULT_PREFERENCES, newProjectParents: { env: "/old" } };
    let file = "";
    let diskFull = true;
    const saver = preferenceSaver({
      read: () => current,
      set: (preferences) => {
        current = preferences;
      },
      write: async (raw) => {
        if (diskFull) throw new Error("Disk full");
        file = raw;
      },
    });
    const pick = () => saver.saveThenApply(() => ({ newProjectParents: { env: "/new" } }));

    const failed = pick();
    // Queued before the pick fails, so it must not carry the pick into the file either.
    const unrelated = saver.save({ baseFontSize: 18 });
    await expect(failed).rejects.toThrow("Disk full");
    diskFull = false;
    await unrelated.catch(() => undefined);
    await saver.save({ codeWordBreak: true });
    expect(current.newProjectParents).toEqual({ env: "/old" });
    expect(decodePreferences(file)).toEqual({ ...current, baseFontSize: 18, codeWordBreak: true });

    const picked = pick();
    const later = saver.save({ baseFontSize: 20 });
    await Promise.all([picked, later]);
    expect(current.newProjectParents).toEqual({ env: "/new" });
    expect(decodePreferences(file)).toEqual(current);
  });
});

describe("decodePreferences", () => {
  it("defaults a missing or unreadable file", () => {
    expect(DEFAULT_PREFERENCES.streamingHapticsEnabled).toBe(false);
    expect(DEFAULT_PREFERENCES.resizeImageAttachments).toBe(true);
    expect(decodePreferences(undefined)).toEqual(DEFAULT_PREFERENCES);
    expect(decodePreferences(JSON.stringify({})).streamingHapticsEnabled).toBe(false);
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
      pullRequestNewestFirst: false,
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
      lastModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "fable",
        options: [{ id: "effort", value: "max" }],
      },
      modelOptionMemory: { claudeAgent: { fable: [{ id: "effort", value: "max" }] } },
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
      dismissedStoreUpdate: "2.7.0",
      openedWrapped2026: true,
      reviewPrompt: {
        startedAt: 1_750_000_000_000,
        finishedRunIds: ["run-1"],
        askedAt: null,
      },
      connectDevicesSeenThrough: { "env-1": 1_750_000_000_000 },
      newProjectParents: { "env-1": "/srv/code" },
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
