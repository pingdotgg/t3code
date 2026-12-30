import { msg } from "gt-i18n";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type ClientSettings,
  type ClientSettingsPatch,
  type ClientServerSettingsPatch,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import {
  isDefaultSidebarRowLayout,
  resolveSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import * as Equal from "effect/Equal";

import type { CoreThemeState, CoreThemeStatePatch } from "../../domain/settings/CoreThemes.ts";
import {
  DEFAULT_CORE_DEVICE_PREFERENCES,
  type CoreDevicePreferences,
  type CoreDevicePreferencesPatch,
} from "../../domain/settings/CoreSettingsDomain.ts";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
} from "../thread/details/items.ts";
import { isElectron } from "../../lib/desktop.ts";
import { sameSnoozeChoices } from "./DataSnoozeEditor.ts";

// apps/web's "Restore device defaults" (useSettingsRestore in SettingsPanels.tsx): the theme, the
// device's client settings and the primary environment's server settings it lists, in its order.

type Key = keyof UnifiedSettings;

/** Whether a setting, resolved as it shows, differs from its default. */
type ShownDiffers = (sources: RestoreSources) => boolean;

const sidebarRowsDiffer: ShownDiffers = ({ client }) =>
  client !== null && !isDefaultSidebarRowLayout(resolveSidebarRowLayout(client.sidebarRowLayout));
const threadDetailsDiffer: ShownDiffers = ({ client }) =>
  client !== null &&
  (!isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(client)) ||
    !isDefaultThreadDetailsOrder(resolveThreadDetailsOrder(client)));
const resizeImagesDiffer: ShownDiffers = ({ device }) =>
  device !== null &&
  device.resizeImageAttachments !== DEFAULT_CORE_DEVICE_PREFERENCES.resizeImageAttachments;

/**
 * Each label and the settings it covers; a label shows when any of them differs, or, for a
 * setting with its own comparison, when that says so.
 */
const RESTORABLE: ReadonlyArray<readonly [string, ReadonlyArray<Key>, ShownDiffers?]> = [
  [msg("Contrast"), ["appearanceContrast"]],
  [msg("Glass opacity"), ["glassOpacity"]],
  [msg("Diff colors"), ["diffColorScheme"]],
  [msg("Chat width"), ["chatWidth"]],
  [msg("HTML preview width"), ["htmlPreviewWidth"]],
  [msg("Effort display"), ["effortDisplay"]],
  [msg("Render math"), ["mathRenderingEnabled"]],
  [msg("Panel animations"), ["panelAnimationDurationMs"]],
  [msg("Environment identification"), ["environmentIdentificationMode"]],
  [msg("Language"), ["language"]],
  [msg("Show usage consumed"), ["usageLimitsShowUsed"]],
  [msg("Time format"), ["timestampFormat"]],
  [msg("Thread notifications"), ["notificationMode"]],
  [msg("Only when a thread needs you"), ["notificationsOnlyWhenNeeded"]],
  // apps/web lists it on the desktop only, where the setting shows.
  [
    msg("T3 Connect join requests"),
    ["hostRequestNotificationsEnabled"],
    ({ client }) => isElectron && client !== null && !client.hostRequestNotificationsEnabled,
  ],
  [msg("In-app notifications"), ["inAppNotificationsEnabled"]],
  [msg("Project Grouping"), ["sidebarProjectGroupingMode"]],
  [msg("Project order"), ["sidebarProjectSortOrder"]],
  [msg("Working section"), ["sidebarWorkingShelfEnabled"]],
  [msg("Boring sidebar (group by project)"), ["boringSidebarEnabled"]],
  [msg("Two-line folder rows"), ["boringSidebarMultilineRows"]],
  [msg("Auto-settle inactive threads"), ["sidebarAutoSettleAfterDays"]],
  [msg("Keep threads with a PR"), ["sidebarAutoSettleKeepPullRequests"]],
  [msg("Auto-settle merged threads"), ["sidebarAutoSettleOnMerge"]],
  [msg("Resume after usage limits"), ["autoResumeLimitedThreads"]],
  [msg("Snooze until limits reset"), ["snoozeLimitedThreads"]],
  [msg("Snooze options"), ["snoozePresets"]],
  [msg("Word wrap"), ["wordWrap"]],
  [msg("Composer context"), ["persistComposerContextStrip"]],
  [msg("Shared panel width"), ["sharedPanelWidth"]],
  [msg("Interface font"), ["fontFamilySans", "fontSizeInterface"]],
  [msg("Prompt font"), ["fontFamilyComposer", "fontSizePrompt"]],
  [msg("Code font"), ["fontFamilyCode", "fontSizeCode"]],
  [msg("Terminal font"), ["fontFamilyTerminal", "fontSizeTerminal"]],
  [msg("Font smoothing"), ["fontSmoothing"]],
  [msg("Sidebar thread rows"), ["sidebarRowLayout"], sidebarRowsDiffer],
  [
    msg("Thread details"),
    ["threadDetailsItems", "threadDetailsOrder", "threadDetailsUsageEnabled"],
    threadDetailsDiffer,
  ],
  [msg("Default diff file state"), ["diffFilesCollapsed"]],
  [msg("Diff whitespace changes"), ["diffIgnoreWhitespace"]],
  [msg("Diff layout"), ["diffLayout"]],
  [msg("Open pull requests and changes panels proactively"), ["proactivePanelsEnabled"]],
  [msg("Show skills in slash menu"), ["showSkillsInSlashMenu"]],
  [msg("Rich text composer"), ["composerRichTextEnabled"]],
  [msg("Send shortcut"), ["sendShortcut"]],
  [msg("Resize image attachments"), [], resizeImagesDiffer],
  [msg("Follow-up behavior"), ["followUpBehavior"]],
  [msg("Open subagents and side chats in"), ["sideThreadOpenTarget"]],
  [msg("Open file links in"), ["fileLinkOpenTarget"]],
  [msg("Open threads at your last message"), ["openThreadsAtLastUserMessage"]],
  [msg("Tool calls in chat"), ["toolCallVisibility"]],
  [msg("Screen reader announcements"), ["screenReaderAnnouncements"]],
  [msg("Screen reader window title"), ["screenReaderWindowTitle"]],
  [msg("Response streaming"), ["responseStreamingMode"]],
  [msg("Provider update checks"), ["enableProviderUpdateChecks"]],
  [msg("Continue threads after restarts"), ["continueThreadsAfterServerUpdate"]],
  [
    msg("Background activity"),
    [
      "backgroundActivity",
      "backgroundActivityProfile",
      "automaticGitFetchInterval",
      "providerHealthRefreshInterval",
    ],
  ],
  [msg("Keep awake while agents work"), ["keepAwakeWhileAgentsWork"]],
  [msg("New thread mode"), ["defaultThreadEnvMode"]],
  [msg("New worktrees start from remote"), ["newWorktreesStartFromOrigin"]],
  [msg("Add project base directory"), ["addProjectBaseDirectory"]],
  [msg("Clone into host folders"), ["ghqCloneLayout"]],
  [msg("Unpin confirmation"), ["confirmThreadUnpin"]],
  [msg("Archive confirmation"), ["confirmThreadArchive"]],
  [msg("Terminal close confirmation"), ["confirmTerminalClose"]],
  [msg("Delete confirmation"), ["confirmThreadDelete"]],
  [msg("Quit shortcut"), ["confirmQuit"]],
  [msg("Text generation model"), ["textGenerationModelSelection"]],
  [msg("Thread title instructions"), ["threadTitleInstructions"]],
  [msg("Browser viewport"), ["browserDefaultViewport"]],
  [msg("Browser zoom"), ["browserDefaultZoomFactor"]],
  [msg("Browser appearance"), ["browserDefaultAppearance"]],
  [msg("Recording frame rate"), ["browserRecordingFrameRate"]],
  [msg("Recording key presses"), ["browserRecordingShowKeyPresses"]],
  [msg("Recording mouse presses"), ["browserRecordingShowMousePresses"]],
  [msg("Open links in"), ["browserLinkTarget"]],
  [msg("Search engine"), ["browserSearchEngine", "browserCustomSearchUrl"]],
  [msg("Floating preview"), ["browserAutoShowFloatingPreview"]],
  [msg("Open pull requests in T3 Code"), ["pullRequestLinksOpenInApp"]],
  [msg("Agent browser access"), ["enableAgentBrowserAccess"]],
];

const isClientKey = (key: Key) => Object.hasOwn(DEFAULT_CLIENT_SETTINGS, key);

export interface RestoreSources {
  readonly client: ClientSettings | null;
  readonly server: ServerSettings | null;
  readonly theme: CoreThemeState | null;
  readonly device: CoreDevicePreferences | null;
}

const current = (sources: RestoreSources, key: Key): unknown => {
  const settings: Partial<Record<Key, unknown>> | null = isClientKey(key)
    ? sources.client
    : sources.server;
  return settings === null ? undefined : settings[key];
};

const differs = (sources: RestoreSources, key: Key) => {
  const value = current(sources, key);
  if (value === undefined) return false;
  // Row order is only display order, so reordered snooze options still match the defaults.
  if (key === "snoozePresets") return !sameSnoozeChoices(sources.server?.snoozePresets ?? []);
  return !Equal.equals(value ?? null, DEFAULT_UNIFIED_SETTINGS[key] ?? null);
};

/** The labels of what a restore would reset, as apps/web lists them. */
export function changedDeviceSettingLabels(sources: RestoreSources): ReadonlyArray<string> {
  const theme = sources.theme;
  return [
    ...((sources.device?.hiddenNavigationEntries.length ?? 0) > 0
      ? [msg("Navigation entries")]
      : []),
    ...(theme !== null && theme.preference !== "system" ? [msg("Theme")] : []),
    ...(theme !== null && theme.appearanceMode !== "system" ? [msg("Follow system")] : []),
    ...(theme !== null && (theme.halves.light !== null || theme.halves.dark !== null)
      ? [msg("Theme mix")]
      : []),
    ...RESTORABLE.filter(([, keys, shownDiffers]) =>
      shownDiffers === undefined
        ? keys.some((key) => differs(sources, key))
        : shownDiffers(sources),
    ).map(([label]) => label),
  ];
}

const defaultsFor = (keys: ReadonlyArray<Key>) =>
  Object.fromEntries(keys.map((key) => [key, DEFAULT_UNIFIED_SETTINGS[key]]));

const ALL_KEYS = RESTORABLE.flatMap(([, keys]) => keys);

/** What a restore writes: the theme, the device's client settings and the server's. */
export function deviceDefaultsPatches(): {
  readonly theme: CoreThemeStatePatch;
  readonly device: CoreDevicePreferencesPatch;
  readonly client: ClientSettingsPatch;
  readonly server: typeof ClientServerSettingsPatch.Type;
} {
  return {
    theme: { preference: "system", appearanceMode: "system", halves: { light: null, dark: null } },
    device: {
      hiddenNavigationEntries: [],
      resizeImageAttachments: DEFAULT_CORE_DEVICE_PREFERENCES.resizeImageAttachments,
    },
    client: defaultsFor(ALL_KEYS.filter(isClientKey)),
    server: defaultsFor(ALL_KEYS.filter((key) => !isClientKey(key))),
  };
}
