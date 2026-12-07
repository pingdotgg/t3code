/* oxlint-disable t3code/no-untranslated-copy -- Plana organization admin console */
import type { ClientSettingsSchema, ServerSettings } from "@t3tools/contracts";
import { BUILT_IN_THEMES, PLANA_THEME } from "@t3tools/shared/themePalettes";

import type { SettingsSearchItemId } from "../components/settings/settingsSearch";

/** A setting the admin page offers. Select options default to the schema's string literals. */
export interface AdminSettingRow {
  /** The Settings row that shows it, so admins can hide it; null when no single row does. */
  readonly rowId: SettingsSearchItemId | null;
  readonly label: string;
  readonly description: string;
  readonly options?: Readonly<Record<string, string>>;
}

/**
 * Every settings key needs an explicit decision: a row, or `null` for settings the admin page
 * does not offer. When upstream adds or removes a setting, the type check fails until this
 * table says which it is.
 */
type AdminTable<Fields> = { readonly [Key in keyof Fields]: AdminSettingRow | null };

export const SERVER_SETTING_ADMIN = {
  favorites: null,
  providerModelPreferences: null,
  worktreeCleanup: null,
  storageCleanup: null,
  worktreesDirectory: null,
  fastWorktreeCheckout: null,
  previousWorktreesDirectories: null,
  responseStreamingMode: {
    rowId: "response-streaming",
    label: "Response streaming",
    description: "Whether agent replies appear per paragraph or once the turn is done.",
  },
  agentFeedback: null,
  enableProviderUpdateChecks: {
    rowId: "provider-update-checks",
    label: "Provider update checks",
    description: "Check for new versions of agent CLIs.",
  },
  continueThreadsAfterServerUpdate: {
    rowId: "continue-threads-after-server-update",
    label: "Continue threads after updates",
    description: "Resume running threads after the server restarts for an update.",
  },
  keepAwakeWhileAgentsWork: {
    rowId: "keep-awake-while-agents-work",
    label: "Keep awake while agents work",
    description: "Stop the machine from sleeping while a run is active.",
  },
  requireConnectDeviceApproval: {
    rowId: "connect-device-approval",
    label: "Approve new devices",
    description: "New T3 Connect devices wait for approval from a trusted device.",
  },
  enableAgentBrowserAccess: {
    rowId: "agent-browser-access",
    label: "Agent browser access",
    description: "Let agents drive the built-in browser.",
  },
  enablePreviewTunnel: null,
  cloudSpeechCredentials: null,
  speechModelId: null,
  speechAcceleration: null,
  speechModelUnloadTimeout: null,
  speechProjectCustomWords: null,
  speechPostProcessingModelSelection: null,
  projectAgentBrowserAccessOverrides: null,
  defaultAutoPull: {
    rowId: "automatic-pull",
    label: "Auto-pull projects",
    description: "Pull new commits into projects automatically.",
  },
  defaultProjectScripts: null,
  projectScriptOverrides: null,
  projectAutoPullOverrides: null,
  defaultModelSelection: null,
  fallbackModelSelection: null,
  defaultRuntimeMode: {
    rowId: "default-permissions",
    label: "Default permission mode",
    description: "Permission mode for new threads. Must not exceed the runtime ceiling.",
  },
  projectSettingsOverrides: null,
  projectSettingsFolded: null,
  providerDisplayNamesMigrated: null,
  enableAgentDeviceAccess: {
    rowId: "agent-device-access",
    label: "Agent device access",
    description: "Let agents control connected phones and simulators.",
  },
  enableDeviceSupport: {
    rowId: "device-hub",
    label: "Device panel",
    description: "Show the panel for connected phones and simulators.",
  },
  deviceOnboardingCompleted: null,
  githubStarPromptDismissed: null,
  deviceHosts: null,
  easDeviceHosts: null,
  simlockDeviceHosts: null,
  simlockDeviceHostsEnabled: null,
  sidebarAutoSettleAfterDays: null,
  compactIdleThreads: null,
  idleCompaction: {
    rowId: "compact-idle-threads",
    label: "Idle thread compaction",
    description: "When idle threads get compacted to save context.",
  },
  snoozeLimitedThreads: {
    rowId: "snooze-limited-threads",
    label: "Snooze rate-limited threads",
    description: "Snooze threads that hit a provider usage limit.",
  },
  autoResumeLimitedThreads: {
    rowId: "auto-resume-limited-threads",
    label: "Resume rate-limited threads",
    description: "Resume threads once the provider usage limit resets.",
  },
  snoozePresets: null,
  hiddenThreadTags: null,
  hideTaggedThreads: null,
  guestSharingEnabled: {
    rowId: "guest-links",
    label: "Guest links",
    description: "Allow guest links to threads. Off pauses existing links.",
  },
  linkedEnvironmentsEnabled: {
    rowId: "linked-environments-beta",
    label: "Linked machines",
    description: "Allow links to the user's other machines.",
  },
  workflowsEnabled: {
    rowId: "workflows-beta",
    label: "Workflows",
    description: "Run durable workflows from the T3 home's workflows folder.",
  },
  workflowSkippedRunsKept: null,
  promptSuggestionsEnabled: {
    rowId: "prompt-suggestions-beta",
    label: "Prompt suggestions",
    description: "Agents suggest the next prompt after a turn.",
  },
  mcpGatewayEnabled: {
    rowId: "mcp-gateway-beta",
    label: "MCP gateway",
    description: "Agents reach signed-in HTTP MCP servers through T3.",
  },
  sidebarAutoSettleKeepPullRequests: null,
  sidebarAutoSettleOnMerge: null,
  backgroundActivity: null,
  automaticGitFetchInterval: null,
  providerHealthRefreshInterval: null,
  backgroundActivityProfile: {
    rowId: "background-activity",
    label: "Background activity",
    description: "How often the server refreshes git and provider state.",
  },
  defaultTheme: {
    rowId: null,
    label: "Default theme",
    description: "Theme every client starts with. Users can still pick their own.",
    options: Object.fromEntries(
      [PLANA_THEME, ...BUILT_IN_THEMES].map((theme) => [theme.id, theme.label]),
    ),
  },
  defaultThemeSetAt: null,
  defaultAppearance: null,
  defaultAppearanceSetAt: null,
  environmentIcon: null,
  environmentName: null,
  defaultThreadEnvMode: null,
  newWorktreesStartFromOrigin: {
    rowId: "start-from-origin",
    label: "Worktrees start from origin",
    description: "New worktrees branch from the remote's default branch.",
  },
  worktreeSubmodules: null,
  addProjectBaseDirectory: null,
  ghqCloneLayout: null,
  textGenerationModelSelection: null,
  threadTitleInstructions: null,
  branchNamingMode: {
    rowId: "worktree-branch-naming",
    label: "Branch naming",
    description: "How new branches are named.",
  },
  branchNamePrefix: null,
  branchNameInstructions: null,
  removeAgentCreditsOnMerge: {
    rowId: "remove-agent-credits-on-merge",
    label: "Remove agent credits on merge",
    description: "Strip agent co-author lines when merging pull requests.",
  },
  sourceControlWritingStyle: null,
  sourceControlWriterModelSelection: null,
  reviewGuidesEnabled: {
    rowId: "review-guides",
    label: "Review guides",
    description: "Generate review guides for pull requests.",
  },
  reviewGuideModelSelection: null,
  reviewGuideInstructions: null,
  pullRequestMergeMethod: null,
  providerInstances: null,
  observability: null,
  sourceControlHosts: null,
  offeredSourceControlProviders: null,
  usageLimitSources: null,
  textGenerators: null,
  secretProviders: null,
  usageHistoryRetentionDays: null,
  usagePriceOverrides: null,
  usageModelAliases: null,
  usageModelFilter: null,
  mcpServers: null,
  disabledSkills: null,
  workspaceMcp: null,
  mcpAppPages: null,
} satisfies AdminTable<typeof ServerSettings.fields>;

export const CLIENT_SETTING_ADMIN = {
  notificationMode: {
    rowId: "thread-notifications",
    label: "Notifications",
    description: "How finished turns and questions get the user's attention.",
  },
  inAppNotificationsEnabled: null,
  diffColorScheme: null,
  chatWidth: {
    rowId: "chat-width",
    label: "Chat width",
    description: "Width of the conversation column.",
  },
  htmlPreviewWidth: null,
  effortDisplay: null,
  loadBalancingEnabled: null,
  loadBalancingWeights: null,
  appearanceContrast: null,
  panelAnimationDurationMs: null,
  browserDefaultViewport: null,
  browserDefaultZoomFactor: null,
  browserDefaultAppearance: null,
  browserRecordingFrameRate: null,
  browserRecordingShowKeyPresses: null,
  browserRecordingShowMousePresses: null,
  browserLinkTarget: null,
  browserSearchEngine: null,
  browserCustomSearchUrl: null,
  browserAutoShowFloatingPreview: null,
  browserProfiles: null,
  browserDefaultProfileId: null,
  confirmQuit: null,
  confirmThreadArchive: {
    rowId: "archive-confirmation",
    label: "Confirm archiving",
    description: "Ask before archiving a thread.",
  },
  confirmTerminalClose: null,
  confirmThreadDelete: {
    rowId: "delete-confirmation",
    label: "Confirm deleting",
    description: "Ask before deleting a thread.",
  },
  confirmThreadUnpin: null,
  diffFilesCollapsed: null,
  diffIgnoreWhitespace: null,
  diffLayout: null,
  environmentIdentificationMode: null,
  glassOpacity: null,
  fontSizeInterface: null,
  fontSizePrompt: null,
  fontSizeCode: null,
  fontSizeTerminal: null,
  fontFamilyCode: null,
  fontFamilyComposer: null,
  fontFamilySans: {
    rowId: "interface-font",
    label: "Interface font",
    description: "Typeface for the interface.",
    options: {
      "Instrument Sans Variable": "Instrument Sans (Plana)",
      "Inter Variable": "Inter (T3 Code)",
    },
  },
  fontFamilyTerminal: null,
  fontSmoothing: null,
  onboardingCompletedAt: null,
  githubStarPromptDismissed: null,
  persistComposerContextStrip: null,
  favorites: null,
  providerModelPreferences: null,
  pullRequestMergeMethodOverrides: null,
  pullRequestLinksOpenInApp: null,
  composerRichTextEnabled: null,
  sendShortcut: {
    rowId: "send-shortcut",
    label: "Send shortcut",
    description: "Which keys send a message.",
  },
  followUpBehavior: {
    rowId: "follow-up-behavior",
    label: "Follow-up messages",
    description: "Whether a message sent during a turn waits in a queue or steers the agent.",
  },
  sideThreadOpenTarget: null,
  proactivePanelsEnabled: {
    rowId: "proactive-panels",
    label: "Proactive side panels",
    description: "Open side panels automatically when agents produce artifacts.",
  },
  showSkillsInSlashMenu: {
    rowId: "skills-in-slash-menu",
    label: "Skills in slash menu",
    description: "Include agent skills in the composer's / menu.",
  },
  boringSidebarEnabled: null,
  boringSidebarMultilineRows: null,
  toolCallVisibility: {
    rowId: "tool-call-visibility",
    label: "Tool call visibility",
    description: "How much raw tool output appears in threads. Mobile enforces this one too.",
    options: {
      zen: "Zen (cleanest)",
      hideAll: "Hide all tool calls",
      hideSuccessful: "Hide successful",
      showAll: "Show all",
    },
  },
  screenReaderAnnouncements: null,
  screenReaderWindowTitle: null,
  threadDetailsUsageEnabled: null,
  threadDetailsItems: null,
  threadDetailsOrder: null,
  sidebarRowLayout: null,
  sidebarWorkingShelfEnabled: null,
  sidebarProjectGroupingMode: null,
  sidebarProjectGroupingOverrides: null,
  sidebarProjectSortOrder: null,
  sidebarThreadSortOrder: {
    rowId: null,
    label: "Thread order",
    description: "How conversations are ordered in the sidebar.",
    options: { updated_at: "Recently updated", created_at: "Recently created" },
  },
  timestampFormat: {
    rowId: "time-format",
    label: "Time format",
    description: "How times are shown.",
  },
  voiceMicrophone: null,
  voiceMicrophones: null,
  voiceShortcutMode: null,
  readAloud: null,
  speechLanguage: null,
  speechTranslateToEnglish: null,
  speechCustomWords: null,
  speechSilenceFiltering: null,
  speechStreaming: null,
  speechRemoveFillerWords: null,
  speechPostProcessingPrompt: null,
  speechCorrectionWord: null,
  language: {
    rowId: "language",
    label: "Language",
    description: "Interface language until the user picks their own.",
    options: { sv: "Svenska (sv)", en: "English (en)", system: "System locale" },
  },
  snapShotEnabled: null,
  snapShotIncludeAccessibility: null,
  snapShotShortcut: null,
  snapShotPlaySound: null,
  snapShotSound: null,
  snapShotFlash: null,
  snapShotAnimations: null,
  wordWrap: null,
  mathRenderingEnabled: null,
  planaHiddenApps: null,
} satisfies AdminTable<typeof ClientSettingsSchema.fields>;

/** The Settings rows a policy's `ui.hiddenSettings` hides. */
export function hiddenSettingRowIds(hiddenSettings: ReadonlyArray<string>): ReadonlySet<string> {
  const tables: ReadonlyArray<Readonly<Record<string, AdminSettingRow | null>>> = [
    SERVER_SETTING_ADMIN,
    CLIENT_SETTING_ADMIN,
  ];
  return new Set(
    hiddenSettings.flatMap((key) =>
      tables.flatMap((table) => {
        const rowId = table[key]?.rowId;
        return rowId ? [rowId] : [];
      }),
    ),
  );
}
/* oxlint-enable t3code/no-untranslated-copy */
