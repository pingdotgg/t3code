/** Settings pages a Settings row opens. */
export const SETTINGS_PAGE_TARGETS = [
  "SettingsEnvironments",
  "SettingsMeituan",
  "SettingsSharingAccess",
  "SettingsNotifications",
  "SettingsThreads",
  "SettingsAbout",
  "SettingsArchive",
  "SettingsAppearance",
  "SettingsLanguage",
  "SettingsNavigation",
  "SettingsThreadRows",
  "SettingsThreadMenu",
  "SettingsOrganization",
  "SettingsProjectOverview",
  "SettingsRequirements",
  "SettingsEnvironmentSourceControl",
  "SettingsWorktrees",
  "SettingsEnvironmentMaintenance",
  "SettingsBot",
  "SettingsProviderAccounts",
  "SettingsSkills",
  "SettingsKeyboard",
  "SettingsVoice",
  "SettingsFollowUp",
  "SettingsTools",
  "SettingsScheduledTasks",
  "SettingsProjectGrouping",
  "SettingsClientStorage",
  "SettingsDiagnostics",
  "SettingsOpenSourceLicenses",
  "SettingsUsage",
] as const;

export type SettingsPageTarget = (typeof SETTINGS_PAGE_TARGETS)[number];

export type SettingsLegalDocumentTarget = "SettingsLegal";
