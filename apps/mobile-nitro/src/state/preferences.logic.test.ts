import { describe, expect, it } from "@effect/vitest";

import {
  decodePreferences,
  DEFAULT_PREFERENCES,
  encodePreferences,
  resolveAndroidNavigationStyle,
  resolveAppearance,
  resolveCodeSurfaceMetrics,
  resolveMarkdownFontSizes,
  resolveMarkdownReplySpacing,
  resolveMobileFontId,
} from "./preferences.logic.ts";

describe("decodePreferences", () => {
  it("defaults a missing or unreadable file", () => {
    expect(DEFAULT_PREFERENCES.streamingHapticsEnabled).toBe(false);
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
          chatLineSpacing: "relaxed",
          chatParagraphSpacing: "huge",
          codeWordBreak: true,
        }),
      ),
    ).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: "dark",
      followUpBehavior: "steer",
      projectGroupingMode: "separate",
      toolCallVisibility: "zen",
      baseFontSize: 22,
      chatLineSpacing: "relaxed",
      chatParagraphSpacing: "default",
      codeWordBreak: true,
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
      chatLineSpacing: "relaxed",
      chatParagraphSpacing: "spacious",
      codeFontSize: 14,
      codeWordBreak: true,
      terminalFontSize: 12.5,
      androidNavigationStyle: "one-ui",
      followUpBehavior: "queue",
      composerEnterBehavior: "newline",
      projectGroupingMode: "repository_path",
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
      ],
      workingShelfEnabled: false,
      boringSidebarEnabled: true,
      useLastProjectForNewThreads: false,
      lastThreadProject: { environmentId: "env-1", projectId: "proj-1" },
      navigationTabOrder: ["threads", "issues", "pullRequests", "usage"],
      hiddenNavigationTabs: ["usage"],
      threadRowLayout: {
        top: ["projectIcon", "title:truncate", "time"],
        middle: [],
        bottom: ["branch:compact", "spacer", "agents"],
        hidden: ["projectName", "environment:wide", "pullRequest", "issues", "subagents"],
        keep: [],
      },
      connectionTracesEnabled: false,
      threadListWorkingShelfExpanded: true,
      threadListCollapsedProjectFolders: ["repo:github.com/t3/code"],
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
      liveActivitiesEnabled: false,
      streamingHapticsEnabled: true,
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
      chatLineSpacing: "default",
      chatParagraphSpacing: "default",
      codeFontSize: 12,
      terminalFontSize: 10.5,
      codeWordBreak: false,
      isCodeFontSizeCustom: false,
      isTerminalFontSizeCustom: false,
    });

    expect(
      resolveAppearance({
        baseFontSize: 20,
        chatLineSpacing: "spacious",
        chatParagraphSpacing: "relaxed",
        codeFontSize: null,
        terminalFontSize: null,
        codeWordBreak: true,
      }),
    ).toEqual({
      baseFontSize: 20,
      chatLineSpacing: "spacious",
      chatParagraphSpacing: "relaxed",
      codeFontSize: 15,
      terminalFontSize: 13,
      codeWordBreak: true,
      isCodeFontSizeCustom: false,
      isTerminalFontSizeCustom: false,
    });
  });

  it("scales markdown and code surface metrics cleanly", () => {
    expect(resolveMarkdownFontSizes(16)).toEqual({
      body: 16,
      bodyLineHeight: 23,
      headingSizes: [21, 19, 17, 15, 15, 15],
      inlineCode: 14,
      codeBlock: 13,
      codeBlockLineHeight: 19,
    });
    expect(resolveCodeSurfaceMetrics(15)).toEqual({
      fontSize: 15,
      lineNumberFontSize: 14,
      rowHeight: 25,
    });
    expect(resolveMarkdownReplySpacing(16)).toEqual({
      lineHeight: 23,
      paragraphSpacing: 8,
      listItemSpacing: 0,
      headingMarginTop: 8,
      headingMarginBottom: 8,
      blockMarginBottom: 12,
    });
    expect(
      resolveMarkdownReplySpacing(16, { lineSpacing: "relaxed", paragraphSpacing: "relaxed" }),
    ).toEqual({
      lineHeight: 28,
      paragraphSpacing: 18,
      listItemSpacing: 6,
      headingMarginTop: 10,
      headingMarginBottom: 10,
      blockMarginBottom: 18,
    });
    expect(
      resolveMarkdownReplySpacing(16, { lineSpacing: "spacious", paragraphSpacing: "spacious" }),
    ).toEqual({
      lineHeight: 32,
      paragraphSpacing: 28,
      listItemSpacing: 10,
      headingMarginTop: 12,
      headingMarginBottom: 14,
      blockMarginBottom: 28,
    });
    expect(
      resolveMarkdownReplySpacing(20, { lineSpacing: "spacious", paragraphSpacing: "relaxed" }),
    ).toEqual({
      lineHeight: 40,
      paragraphSpacing: 23,
      listItemSpacing: 8,
      headingMarginTop: 13,
      headingMarginBottom: 13,
      blockMarginBottom: 23,
    });
  });

  it("resolves platform defaults for fonts and Android navigation style", () => {
    expect(resolveMobileFontId(null, "ios")).toBe("system");
    expect(resolveMobileFontId(null, "android")).toBe("dm-sans");
    expect(resolveMobileFontId("system", "android")).toBe("system");
    expect(resolveAndroidNavigationStyle(null, "Samsung")).toBe("one-ui");
    expect(resolveAndroidNavigationStyle(null, "Google")).toBe("material");
    expect(resolveAndroidNavigationStyle("material", "Samsung")).toBe("material");
  });
});
