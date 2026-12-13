import { expect, it } from "vite-plus/test";

import {
  decodeMobileTransferPreferences,
  exportMobileTransferPreferences,
  mobileClientSettingsForExport,
  mobilePreferencesFromClientSettings,
} from "./mobileSettingsTransfer.logic";

it("transfers presentation preferences without including device state", () => {
  const preferences = {
    showRepositoryIcons: false,
    showGroupIcons: false,
    capitalizeProjectNames: false,
    uiLanguage: "zh-CN" as const,
    mathRenderingEnabled: true,
    showPredictedMessages: true,
    toolCallVisibility: "hideSuccessful" as const,
    branchIssuesVisible: false,
    branchIssuesExpanded: true,
    branchIssuesShowEmpty: false,
    branchIssuesSeparate: true,
    boringSidebarMultilineRows: false,
  };
  const devicePreferences = {
    ...preferences,
    planModeEnabled: true,
    collapsedProjectGroups: ["local-group"],
    lastThreadProject: { projectId: "local-project", environmentId: "local-environment" },
    connectOnboardingOptOutAccounts: ["local-account"],
    microphones: [{ kind: "wired" as const, uid: "local-microphone", name: "Local microphone" }],
    dictationEnabled: false,
  };
  const exported = exportMobileTransferPreferences(devicePreferences);
  expect(exported).toEqual(preferences);
  expect(decodeMobileTransferPreferences(JSON.parse(JSON.stringify(exported)))).toEqual(
    preferences,
  );
  expect(decodeMobileTransferPreferences({})).toEqual({});
  expect(() => decodeMobileTransferPreferences({ showRepositoryIcons: "false" })).toThrow();
  const common = mobileClientSettingsForExport({
    ...devicePreferences,
    workingShelfEnabled: false,
    projectGroupingMode: "separate",
    modelFavorites: [],
  });
  expect(common).toEqual({
    showRepositoryIcons: false,
    showGroupIcons: false,
    capitalizeProjectNames: false,
    uiLanguage: "zh-CN",
    mathRenderingEnabled: true,
    showPredictedMessages: true,
    toolCallVisibility: "hideSuccessful",
    branchIssuesExpanded: true,
    branchIssuesShowEmpty: false,
    boringSidebarMultilineRows: false,
    branchIssuesPlacement: "separate",
    sidebarWorkingShelfEnabled: false,
    sidebarProjectGroupingMode: "separate",
    favorites: [],
  });
  expect(
    mobilePreferencesFromClientSettings({
      ...common,
      threadDetailsItems: { issues: false, changes: false },
    }),
  ).toEqual({
    ...preferences,
    workingShelfEnabled: false,
    projectGroupingMode: "separate",
    projectGroupingEnabled: false,
    modelFavorites: [],
  });
  expect(mobilePreferencesFromClientSettings({})).toEqual({});
});

it("preserves system language in the mobile backup and omits it from shared client settings", () => {
  const preferences = { uiLanguage: "system" } as const;
  expect(decodeMobileTransferPreferences(exportMobileTransferPreferences(preferences))).toEqual(
    preferences,
  );
  expect(mobileClientSettingsForExport(preferences)).not.toHaveProperty("uiLanguage");
});

it("preserves custom threadContextMenuLayout in the mobile backup and rejects invalid layouts", () => {
  const preferences = {
    threadContextMenuLayout: {
      quick: ["pin", "rename"],
      primary: ["snooze", "select"],
      secondary: ["settle"],
      hidden: ["bot"],
    },
  };
  const exported = exportMobileTransferPreferences(preferences);
  expect(exported).toEqual(preferences);
  expect(
    decodeMobileTransferPreferences(JSON.parse(JSON.stringify(exported)), {
      onExcessProperty: "error",
    }),
  ).toEqual(preferences);
  expect(decodeMobileTransferPreferences({ threadContextMenuLayout: {} })).toEqual({
    threadContextMenuLayout: {},
  });
  expect(mobileClientSettingsForExport(preferences)).not.toHaveProperty("threadContextMenuLayout");
  expect(() =>
    decodeMobileTransferPreferences({ threadContextMenuLayout: { quick: "pin" } }),
  ).toThrow();
  expect(() =>
    decodeMobileTransferPreferences({ threadContextMenuLayout: { quick: [123] } }),
  ).toThrow();
});

it("preserves notificationsOnlyWhenNeeded in the mobile backup and omits it from shared client settings", () => {
  const preferences = { notificationsOnlyWhenNeeded: true };
  expect(decodeMobileTransferPreferences(exportMobileTransferPreferences(preferences))).toEqual(
    preferences,
  );
  expect(() => decodeMobileTransferPreferences({ notificationsOnlyWhenNeeded: "true" })).toThrow();
  expect(mobileClientSettingsForExport(preferences)).not.toHaveProperty(
    "notificationsOnlyWhenNeeded",
  );
});
