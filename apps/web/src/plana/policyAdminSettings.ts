import type { ClientSettingsSchema, ServerSettings } from "@t3tools/contracts";

import type { SettingsSearchItemId } from "../components/settings/settingsSearch";

/**
 * The Settings row of each setting an organization admin manages; a setting left out has no
 * policy controls. `defaultTheme` and `sidebarThreadSortOrder` have no row; the organization page
 * sets them.
 */
type AdminTable<Fields> = { readonly [Key in keyof Fields]?: SettingsSearchItemId };

export const SERVER_SETTING_ADMIN = {
  responseStreamingMode: "response-streaming",
  enableProviderUpdateChecks: "provider-update-checks",
  continueThreadsAfterServerUpdate: "continue-threads-after-server-update",
  keepAwakeWhileAgentsWork: "keep-awake-while-agents-work",
  requireConnectDeviceApproval: "connect-device-approval",
  enableAgentBrowserAccess: "agent-browser-access",
  defaultAutoPull: "automatic-pull",
  defaultRuntimeMode: "default-permissions",
  enableAgentDeviceAccess: "agent-device-access",
  enableDeviceSupport: "device-hub",
  idleCompaction: "compact-idle-threads",
  snoozeLimitedThreads: "snooze-limited-threads",
  autoResumeLimitedThreads: "auto-resume-limited-threads",
  guestSharingEnabled: "guest-links",
  linkedEnvironmentsEnabled: "linked-environments-beta",
  workflowsEnabled: "workflows-beta",
  promptSuggestionsEnabled: "prompt-suggestions-beta",
  mcpGatewayEnabled: "mcp-gateway-beta",
  backgroundActivity: "background-activity",
  newWorktreesStartFromOrigin: "start-from-origin",
  branchNamingMode: "worktree-branch-naming",
  removeAgentCreditsOnMerge: "remove-agent-credits-on-merge",
  reviewGuidesEnabled: "review-guides",
} satisfies AdminTable<typeof ServerSettings.fields>;

export const CLIENT_SETTING_ADMIN = {
  notificationMode: "thread-notifications",
  chatWidth: "chat-width",
  confirmThreadArchive: "archive-confirmation",
  confirmThreadDelete: "delete-confirmation",
  fontFamilySans: "interface-font",
  sendShortcut: "send-shortcut",
  followUpBehavior: "follow-up-behavior",
  proactivePanelsEnabled: "proactive-panels",
  showSkillsInSlashMenu: "skills-in-slash-menu",
  toolCallVisibility: "tool-call-visibility",
  sidebarRowLayout: "sidebar-row-layout",
  timestampFormat: "time-format",
  language: "language",
} satisfies AdminTable<typeof ClientSettingsSchema.fields>;

/** The Settings rows a policy's `ui.hiddenSettings` hides. */
export function hiddenSettingRowIds(hiddenSettings: ReadonlyArray<string>): ReadonlySet<string> {
  const tables: ReadonlyArray<Readonly<Record<string, SettingsSearchItemId>>> = [
    SERVER_SETTING_ADMIN,
    CLIENT_SETTING_ADMIN,
  ];
  return new Set(
    hiddenSettings.flatMap((key) =>
      tables.flatMap((table) => {
        const rowId = table[key];
        return rowId ? [rowId] : [];
      }),
    ),
  );
}
