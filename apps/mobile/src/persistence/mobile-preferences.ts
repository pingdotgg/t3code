import {
  readHardwareShortcutOverrides,
  type HardwareShortcutOverrides,
} from "@t3tools/client-runtime/hardware-shortcuts";
import { ThreadSwipePreferences } from "@t3tools/client-runtime/state/thread-list";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueInvolvement, IssueListSort, IssueListState } from "@t3tools/contracts/issue";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import {
  type DiffColorScheme,
  type EffortDisplay,
  ScreenReaderAnnouncements,
  SidebarProjectGroupingMode,
  TimestampFormat,
  ToolCallVisibility,
} from "@t3tools/contracts/settings";
import { HomeProjectSortOrder } from "@t3tools/client-runtime/state/home-project-scopes";
import {
  type SpeechPreferences,
  readSpeechPreferences,
} from "@t3tools/client-runtime/speech-preferences";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { SavedViewIdentity } from "@t3tools/client-runtime/saved-views";
import { readSearchQueryHistory } from "@t3tools/client-runtime/search-query-history";
import {
  PullRequestListControls,
  PullRequestSavedView,
} from "@t3tools/client-runtime/pull-request-list";
import { ReviewPromptHistory } from "@t3tools/client-runtime/app-store";
import {
  HostPressureDismissal,
  type HostPressureDismissals,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import type { AndroidNavigationStyle } from "../lib/androidNavigationStyle";
import type { MobileFontId, MobileMonoFontId, MobilePromptFontId } from "../lib/fontFamilies";
import type { ComposerEnterBehavior } from "../lib/composerEnterBehavior";
import type { FollowUpBehavior } from "../lib/followUpBehavior";
import type { ReviewDefaultSection } from "../features/review/reviewModel";
import { isMicrophoneKind, type MicrophoneEntry } from "../lib/microphonePriority";
import {
  type MobileThemeId,
  type MobileThemeMode,
  isMobileThemeId,
  normalizeThemeContrast,
  readSavedMobileThemes,
} from "../lib/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import * as MobileDatabase from "./mobile-database";
import * as MobileSecureStorage from "./mobile-secure-storage";
import { MobileStorageDecodeError, MobileStorageEncodeError } from "./mobile-storage";

const PREFERENCES_KEY = "t3code.preferences";
const PREFERENCES_FALLBACK_KEY = "t3code.preferences.fallback";
const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export { PullRequestListControls, PullRequestSavedView };
const isThreadSwipePreferences = Schema.is(ThreadSwipePreferences);
const isPullRequestSavedView = Schema.is(PullRequestSavedView);

export const IssueSavedView = Schema.Struct({
  ...SavedViewIdentity.fields,
  query: Schema.String,
  state: IssueListState,
  involvement: IssueInvolvement,
  sort: IssueListSort,
  labels: Schema.Array(Schema.String),
  assignee: Schema.NullOr(
    Schema.Struct({ login: Schema.String, name: Schema.NullOr(Schema.String) }),
  ),
  projectId: Schema.optional(ProjectId),
  projectEnvironmentId: Schema.optional(EnvironmentId),
});
export type IssueSavedView = typeof IssueSavedView.Type;
const isIssueSavedView = Schema.is(IssueSavedView);
const isHostPressureDismissal = Schema.is(HostPressureDismissal);
const isReviewPromptHistory = Schema.is(ReviewPromptHistory);

const ThreadListFilters = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  projectKey: Schema.NullOr(Schema.String),
});
export type ThreadListFilters = typeof ThreadListFilters.Type;

const PullRequestListPreferences = Schema.Struct({
  environmentId: Schema.NullOr(Schema.String),
  controls: Schema.Record(Schema.String, PullRequestListControls),
});
export type PullRequestListPreferences = typeof PullRequestListPreferences.Type;

/**
 * The page each workspace tab last showed, reopened when the tab returns with columns. `key` is
 * that page's route key: reopening under the same key reuses the screen a tab kept mounted.
 */
const WorkspaceSelections = Schema.Struct({
  threads: Schema.optional(
    Schema.Struct({
      environmentId: Schema.String,
      threadId: Schema.String,
      key: Schema.optional(Schema.String),
    }),
  ),
  pullRequests: Schema.optional(
    Schema.Struct({
      environmentId: Schema.String,
      projectId: Schema.String,
      repository: Schema.String,
      number: Schema.Number,
      host: Schema.optional(Schema.String),
      key: Schema.optional(Schema.String),
    }),
  ),
  issues: Schema.optional(
    Schema.Struct({
      environmentId: Schema.String,
      projectId: Schema.String,
      tracker: Schema.String,
      host: Schema.optional(Schema.String),
      scope: Schema.String,
      issueKey: Schema.String,
      key: Schema.optional(Schema.String),
    }),
  ),
  settings: Schema.optional(Schema.String),
  settingsKey: Schema.optional(Schema.String),
  /** A draft the threads tab showed after its last chat; only meaningful in its session. */
  threadsDraft: Schema.optional(Schema.Struct({ key: Schema.String, params: Schema.Unknown })),
});
export type WorkspaceSelections = typeof WorkspaceSelections.Type;

const PullRequestActivityVisibility = Schema.Struct({
  bots: Schema.Boolean,
  resolved: Schema.Boolean,
});
export type PullRequestActivityVisibility = typeof PullRequestActivityVisibility.Type;

const isThreadListFilters = Schema.is(ThreadListFilters);
const isPullRequestActivityVisibility = Schema.is(PullRequestActivityVisibility);
const isWorkspaceSelections = Schema.is(WorkspaceSelections);
const isPullRequestListPreferences = Schema.is(PullRequestListPreferences);
const ThreadProject = Schema.Struct({
  environmentId: Schema.NonEmptyString,
  projectId: Schema.NonEmptyString,
});
const isThreadProject = Schema.is(ThreadProject);

export interface Preferences {
  readonly readAloud?: ReadAloudSettings;
  readonly navigationTabOrder?: readonly string[];
  readonly hiddenNavigationTabs?: readonly string[];
  /** Whether pull requests or issues last held the tab bar slot they share. */
  readonly sharedSlotTab?: "pullRequests" | "issues";
  readonly pullRequestHideTestFiles?: boolean;
  readonly pullRequestHideViewedFiles?: boolean;
  /** Which hidden-by-default PR activity is shown: bot comments and resolved or dismissed ones. */
  readonly pullRequestActivityVisibility?: PullRequestActivityVisibility;
  readonly pullRequestNewestFirst?: boolean;
  readonly pullRequestMergeMethod?: PullRequestMergeMethod;
  readonly liveActivitiesEnabled?: boolean;
  /** Push only approvals, questions and failures; finished turns stay quiet. */
  readonly notificationsOnlyWhenNeeded?: boolean;
  /** Unset means on: notification banners also show while the app is open. */
  readonly inAppNotificationsEnabled?: boolean;
  readonly timestampFormat?: TimestampFormat;
  readonly projectSortOrder?: HomeProjectSortOrder;
  readonly confirmThreadUnpin?: boolean;
  readonly confirmThreadArchive?: boolean;
  /** Unset means on, like the terminal's. */
  readonly confirmThreadDelete?: boolean;
  readonly confirmTerminalClose?: boolean;
  readonly themeId?: MobileThemeId;
  readonly lightThemeId?: MobileThemeId;
  readonly darkThemeId?: MobileThemeId;
  /** Themes added on this device; the theme ids name them as `custom:<id>`. */
  readonly customThemes?: ReadonlyArray<ThemeDefinition>;
  readonly themeMode?: MobileThemeMode;
  readonly androidNavigationStyle?: AndroidNavigationStyle;
  readonly baseFontSize?: number;
  readonly fontId?: MobileFontId;
  readonly monoFontId?: MobileMonoFontId;
  /** Null follows the app font. */
  readonly promptFontId?: MobilePromptFontId | null;
  /** Null follows the monospace font. */
  readonly terminalFontId?: MobileMonoFontId | null;
  /** Percent, like the web client's `appearanceContrast`. */
  readonly appearanceContrast?: number;
  readonly effortDisplay?: EffortDisplay;
  /** Unset means on: Dev and Nightly builds name themselves beside the wordmark. */
  readonly stageBadgeEnabled?: boolean;
  /** Keeps the branch control above the composer after a thread starts. */
  readonly persistComposerContext?: boolean;
  readonly terminalFontSize?: number | null;
  readonly markdownFontSize?: number;
  readonly codeFontSize?: number | null;
  readonly codeWordBreak?: boolean;
  readonly diffIgnoreWhitespace?: boolean;
  readonly diffFilesCollapsed?: boolean;
  readonly diffColorScheme?: DiffColorScheme;
  readonly usageLimitsShowUsed?: boolean;
  readonly mathRenderingEnabled?: boolean;
  /** Unset means on: crash reports are sent unless the user turns them off. */
  readonly crashReportsEnabled?: boolean;
  /** Unset means on: connection traces are sent unless the user turns them off. */
  readonly connectionTracesEnabled?: boolean;
  readonly connectOnboardingOptOutAccounts?: ReadonlyArray<string>;
  readonly collapsedProjectGroups?: readonly string[];
  /** Per host, when the newest T3 Connect device this phone has announced first signed in. */
  readonly connectDevicesSeenThrough?: Readonly<Record<string, number>>;
  readonly hostPressureDismissals?: HostPressureDismissals;
  /** The store release whose update notice was swiped away. */
  readonly dismissedStoreUpdate?: string;
  readonly reviewPrompt?: ReviewPromptHistory;
  /** Hardware-keyboard Return behavior in the composer. */
  readonly composerEnterBehavior?: ComposerEnterBehavior;
  readonly hardwareShortcuts?: HardwareShortcutOverrides;
  readonly followUpBehavior?: FollowUpBehavior;
  /** Unset means on: the `/` menu also lists skills. */
  readonly showSkillsInSlashMenu?: boolean;
  /** What VoiceOver and TalkBack hear from the open thread. Unset means status only. */
  readonly screenReaderAnnouncements?: ScreenReaderAnnouncements;
  readonly reviewDefaultSection?: ReviewDefaultSection;
  /** Unset means off: haptic ticks stay silent until opted in. */
  readonly streamingHapticsEnabled?: boolean;
  /** Unset means on: attached images scale down to 2000px on the longest edge unless turned off. */
  readonly resizeImageAttachments?: boolean;
  /** The client `language` setting: a locale code or "system". Unset means English. */
  readonly language?: string;
  readonly microphones?: ReadonlyArray<MicrophoneEntry>;
  readonly dictationEnabled?: boolean;
  readonly rawAudioEnabled?: boolean;
  /** Unset means the defaults of SpeechPreferences. */
  readonly speech?: SpeechPreferences;
  readonly projectGroupingEnabled?: boolean;
  readonly projectGroupingMode?: SidebarProjectGroupingMode;
  /** Rules of single checkouts, by `derivePhysicalProjectKey`. */
  readonly projectGroupingOverrides?: Readonly<Record<string, SidebarProjectGroupingMode>>;
  /** Unset means off; on, a new thread starts on the project's least busy machine. */
  readonly loadBalancingEnabled?: boolean;
  /** How much a machine is preferred, by environment id; 0 leaves it to manual picks. */
  readonly loadBalancingWeights?: Readonly<Record<string, number>>;
  readonly toolCallVisibility?: ToolCallVisibility;
  /** Unset means off; on, a thread opens at its last user message instead of its end. */
  readonly openThreadsAtLastUserMessage?: boolean;
  readonly threadSwipes?: ThreadSwipePreferences;
  /** Thread list card layout, stored like the web client's `sidebarRowLayout`. */
  readonly threadRowLayout?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** When `threadRowLayout` was last set here or by an agent; only newer agent sets apply. */
  readonly threadRowLayoutSetAt?: string;
  readonly sidebarThreadGroupTint?: boolean;
  readonly workingShelfEnabled?: boolean;
  readonly boringSidebarEnabled?: boolean;
  /** Set once the Labs page's experimental-features notice is dismissed. */
  readonly labsWarningAccepted?: boolean;
  /** The kind of question the Workflows tab's Needs you list was last narrowed to. */
  readonly workflowQuestionKind?: string;
  readonly useLastProjectForNewThreads?: boolean;
  readonly lastThreadProject?: typeof ThreadProject.Type;
  readonly modelFavorites?: ReadonlyArray<{
    readonly provider: ProviderInstanceId;
    readonly model: string;
  }>;
  readonly threadListSettledShelfExpanded?: boolean;
  readonly threadListSnoozedShelfExpanded?: boolean;
  readonly threadListWorkingShelfExpanded?: boolean;
  readonly threadListCollapsedProjectFolders?: readonly string[];
  /** Thread groups collapsed or expanded away from how their section starts. */
  readonly threadListToggledGroups?: readonly string[];
  readonly threadListFilters?: ThreadListFilters;
  readonly threadSearchHistory?: ReadonlyArray<string>;
  readonly pullRequestListFilters?: PullRequestListPreferences;
  readonly workspaceSelections?: WorkspaceSelections;
  readonly pullRequestSavedViews?: ReadonlyArray<PullRequestSavedView>;
  readonly issueSavedViews?: ReadonlyArray<IssueSavedView>;
}

export class MobilePreferencesLoadError extends Schema.TaggedError<MobilePreferencesLoadError>()(
  "MobilePreferencesLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to load mobile preferences.";
  }
}

export class MobilePreferencesSaveError extends Schema.TaggedError<MobilePreferencesSaveError>()(
  "MobilePreferencesSaveError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to save mobile preferences.";
  }
}

const isMobilePreferencesSaveError = Schema.is(MobilePreferencesSaveError);

interface PreferencesFallback {
  readonly payload: string;
  readonly updatedAt: number;
  readonly preferences: Preferences;
}

export class MobilePreferencesStore extends Context.Service<
  MobilePreferencesStore,
  {
    readonly load: Effect.Effect<Preferences, MobilePreferencesLoadError>;
    readonly savePatch: (
      patch: Partial<Preferences>,
    ) => Effect.Effect<Preferences, MobilePreferencesSaveError>;
    readonly update: (
      transform: (current: Preferences) => Partial<Preferences>,
    ) => Effect.Effect<Preferences, MobilePreferencesSaveError>;
  }
>()("@t3tools/mobile/persistence/mobile-preferences/MobilePreferencesStore") {}

const isReadAloudSettings = Schema.is(ReadAloudSettings);
const isScreenReaderAnnouncements = Schema.is(ScreenReaderAnnouncements);
const isToolCallVisibility = Schema.is(ToolCallVisibility);
const isTimestampFormat = Schema.is(TimestampFormat);
const isHomeProjectSortOrder = Schema.is(HomeProjectSortOrder);
const isProjectGroupingMode = Schema.is(SidebarProjectGroupingMode);
const isPullRequestMergeMethod = Schema.is(PullRequestMergeMethod);

function sanitizePreferences(parsed: Preferences): Preferences {
  const preferences: {
    readAloud?: ReadAloudSettings;
    navigationTabOrder?: readonly string[];
    hiddenNavigationTabs?: readonly string[];
    sharedSlotTab?: "pullRequests" | "issues";
    pullRequestHideTestFiles?: boolean;
    pullRequestHideViewedFiles?: boolean;
    pullRequestActivityVisibility?: PullRequestActivityVisibility;
    pullRequestNewestFirst?: boolean;
    pullRequestMergeMethod?: PullRequestMergeMethod;
    liveActivitiesEnabled?: boolean;
    notificationsOnlyWhenNeeded?: boolean;
    inAppNotificationsEnabled?: boolean;
    timestampFormat?: TimestampFormat;
    projectSortOrder?: HomeProjectSortOrder;
    confirmThreadUnpin?: boolean;
    confirmThreadArchive?: boolean;
    confirmThreadDelete?: boolean;
    confirmTerminalClose?: boolean;
    themeId?: MobileThemeId;
    lightThemeId?: MobileThemeId;
    darkThemeId?: MobileThemeId;
    customThemes?: ReadonlyArray<ThemeDefinition>;
    themeMode?: MobileThemeMode;
    androidNavigationStyle?: AndroidNavigationStyle;
    baseFontSize?: number;
    fontId?: MobileFontId;
    monoFontId?: MobileMonoFontId;
    promptFontId?: MobilePromptFontId | null;
    terminalFontId?: MobileMonoFontId | null;
    appearanceContrast?: number;
    effortDisplay?: EffortDisplay;
    stageBadgeEnabled?: boolean;
    persistComposerContext?: boolean;
    terminalFontSize?: number | null;
    markdownFontSize?: number;
    codeFontSize?: number | null;
    codeWordBreak?: boolean;
    diffIgnoreWhitespace?: boolean;
    diffFilesCollapsed?: boolean;
    diffColorScheme?: DiffColorScheme;
    usageLimitsShowUsed?: boolean;
    mathRenderingEnabled?: boolean;
    crashReportsEnabled?: boolean;
    connectionTracesEnabled?: boolean;
    connectOnboardingOptOutAccounts?: ReadonlyArray<string>;
    collapsedProjectGroups?: readonly string[];
    connectDevicesSeenThrough?: Readonly<Record<string, number>>;
    hostPressureDismissals?: HostPressureDismissals;
    dismissedStoreUpdate?: string;
    reviewPrompt?: ReviewPromptHistory;
    composerEnterBehavior?: ComposerEnterBehavior;
    hardwareShortcuts?: HardwareShortcutOverrides;
    followUpBehavior?: FollowUpBehavior;
    showSkillsInSlashMenu?: boolean;
    screenReaderAnnouncements?: ScreenReaderAnnouncements;
    reviewDefaultSection?: ReviewDefaultSection;
    streamingHapticsEnabled?: boolean;
    resizeImageAttachments?: boolean;
    language?: string;
    microphones?: ReadonlyArray<MicrophoneEntry>;
    dictationEnabled?: boolean;
    rawAudioEnabled?: boolean;
    speech?: SpeechPreferences;
    projectGroupingEnabled?: boolean;
    projectGroupingMode?: SidebarProjectGroupingMode;
    projectGroupingOverrides?: Readonly<Record<string, SidebarProjectGroupingMode>>;
    loadBalancingEnabled?: boolean;
    loadBalancingWeights?: Readonly<Record<string, number>>;
    toolCallVisibility?: ToolCallVisibility;
    openThreadsAtLastUserMessage?: boolean;
    threadSwipes?: ThreadSwipePreferences;
    threadRowLayout?: Readonly<Record<string, ReadonlyArray<string>>>;
    threadRowLayoutSetAt?: string;
    sidebarThreadGroupTint?: boolean;
    workingShelfEnabled?: boolean;
    boringSidebarEnabled?: boolean;
    labsWarningAccepted?: boolean;
    workflowQuestionKind?: string;
    useLastProjectForNewThreads?: boolean;
    lastThreadProject?: typeof ThreadProject.Type;
    modelFavorites?: Preferences["modelFavorites"];
    threadListSettledShelfExpanded?: boolean;
    threadListSnoozedShelfExpanded?: boolean;
    threadListWorkingShelfExpanded?: boolean;
    threadListCollapsedProjectFolders?: readonly string[];
    threadListToggledGroups?: readonly string[];
    threadListFilters?: ThreadListFilters;
    threadSearchHistory?: ReadonlyArray<string>;
    pullRequestListFilters?: PullRequestListPreferences;
    workspaceSelections?: WorkspaceSelections;
    pullRequestSavedViews?: ReadonlyArray<PullRequestSavedView>;
    issueSavedViews?: ReadonlyArray<IssueSavedView>;
  } = {};

  if (isReadAloudSettings(parsed.readAloud)) preferences.readAloud = parsed.readAloud;

  if (Array.isArray(parsed.hiddenNavigationTabs)) {
    preferences.hiddenNavigationTabs = parsed.hiddenNavigationTabs.filter(
      (tab): tab is string => typeof tab === "string",
    );
  }

  if (Array.isArray(parsed.navigationTabOrder)) {
    preferences.navigationTabOrder = parsed.navigationTabOrder.filter(
      (tab): tab is string => typeof tab === "string",
    );
  }

  if (parsed.sharedSlotTab === "pullRequests" || parsed.sharedSlotTab === "issues") {
    preferences.sharedSlotTab = parsed.sharedSlotTab;
  }

  if (typeof parsed.pullRequestHideTestFiles === "boolean") {
    preferences.pullRequestHideTestFiles = parsed.pullRequestHideTestFiles;
  }

  if (typeof parsed.pullRequestHideViewedFiles === "boolean") {
    preferences.pullRequestHideViewedFiles = parsed.pullRequestHideViewedFiles;
  }

  if (isPullRequestActivityVisibility(parsed.pullRequestActivityVisibility)) {
    preferences.pullRequestActivityVisibility = parsed.pullRequestActivityVisibility;
  }
  if (typeof parsed.pullRequestNewestFirst === "boolean") {
    preferences.pullRequestNewestFirst = parsed.pullRequestNewestFirst;
  }

  if (isPullRequestMergeMethod(parsed.pullRequestMergeMethod)) {
    preferences.pullRequestMergeMethod = parsed.pullRequestMergeMethod;
  }

  if (typeof parsed.liveActivitiesEnabled === "boolean") {
    preferences.liveActivitiesEnabled = parsed.liveActivitiesEnabled;
  }
  if (typeof parsed.notificationsOnlyWhenNeeded === "boolean") {
    preferences.notificationsOnlyWhenNeeded = parsed.notificationsOnlyWhenNeeded;
  }
  for (const key of [
    "inAppNotificationsEnabled",
    "confirmThreadUnpin",
    "confirmThreadArchive",
    "confirmThreadDelete",
    "confirmTerminalClose",
  ] as const) {
    if (typeof parsed[key] === "boolean") preferences[key] = parsed[key];
  }
  if (isTimestampFormat(parsed.timestampFormat)) {
    preferences.timestampFormat = parsed.timestampFormat;
  }
  if (isHomeProjectSortOrder(parsed.projectSortOrder)) {
    preferences.projectSortOrder = parsed.projectSortOrder;
  }
  if (parsed.customThemes !== undefined) {
    preferences.customThemes = readSavedMobileThemes(parsed.customThemes);
  }
  if (isMobileThemeId(parsed.themeId)) preferences.themeId = parsed.themeId;
  if (isMobileThemeId(parsed.lightThemeId)) preferences.lightThemeId = parsed.lightThemeId;
  if (isMobileThemeId(parsed.darkThemeId)) preferences.darkThemeId = parsed.darkThemeId;
  if (
    parsed.themeMode === "system" ||
    parsed.themeMode === "light" ||
    parsed.themeMode === "dark"
  ) {
    preferences.themeMode = parsed.themeMode;
  }
  if (parsed.androidNavigationStyle === "one-ui" || parsed.androidNavigationStyle === "material") {
    preferences.androidNavigationStyle = parsed.androidNavigationStyle;
  }
  if (typeof parsed.baseFontSize === "number") preferences.baseFontSize = parsed.baseFontSize;
  if (parsed.fontId === "system" || parsed.fontId === "dm-sans") preferences.fontId = parsed.fontId;
  if (parsed.monoFontId === "system" || parsed.monoFontId === "meslo") {
    preferences.monoFontId = parsed.monoFontId;
  }
  if (
    parsed.promptFontId === null ||
    parsed.promptFontId === "system" ||
    parsed.promptFontId === "dm-sans" ||
    parsed.promptFontId === "meslo"
  ) {
    preferences.promptFontId = parsed.promptFontId;
  }
  if (
    parsed.terminalFontId === null ||
    parsed.terminalFontId === "system" ||
    parsed.terminalFontId === "meslo"
  ) {
    preferences.terminalFontId = parsed.terminalFontId;
  }
  if (parsed.appearanceContrast !== undefined) {
    preferences.appearanceContrast = normalizeThemeContrast(parsed.appearanceContrast);
  }
  if (parsed.effortDisplay === "label" || parsed.effortDisplay === "bars") {
    preferences.effortDisplay = parsed.effortDisplay;
  }
  if (typeof parsed.stageBadgeEnabled === "boolean") {
    preferences.stageBadgeEnabled = parsed.stageBadgeEnabled;
  }
  if (typeof parsed.persistComposerContext === "boolean") {
    preferences.persistComposerContext = parsed.persistComposerContext;
  }
  if (typeof parsed.terminalFontSize === "number" || parsed.terminalFontSize === null) {
    preferences.terminalFontSize = parsed.terminalFontSize;
  }
  if (typeof parsed.markdownFontSize === "number") {
    preferences.markdownFontSize = parsed.markdownFontSize;
  }
  if (typeof parsed.codeFontSize === "number" || parsed.codeFontSize === null) {
    preferences.codeFontSize = parsed.codeFontSize;
  }
  if (typeof parsed.codeWordBreak === "boolean") preferences.codeWordBreak = parsed.codeWordBreak;
  if (typeof parsed.diffIgnoreWhitespace === "boolean")
    preferences.diffIgnoreWhitespace = parsed.diffIgnoreWhitespace;
  if (typeof parsed.diffFilesCollapsed === "boolean")
    preferences.diffFilesCollapsed = parsed.diffFilesCollapsed;
  if (parsed.diffColorScheme === "red-green" || parsed.diffColorScheme === "blue-orange")
    preferences.diffColorScheme = parsed.diffColorScheme;
  if (typeof parsed.usageLimitsShowUsed === "boolean")
    preferences.usageLimitsShowUsed = parsed.usageLimitsShowUsed;
  if (typeof parsed.mathRenderingEnabled === "boolean")
    preferences.mathRenderingEnabled = parsed.mathRenderingEnabled;
  if (typeof parsed.crashReportsEnabled === "boolean") {
    preferences.crashReportsEnabled = parsed.crashReportsEnabled;
  }
  if (typeof parsed.connectionTracesEnabled === "boolean") {
    preferences.connectionTracesEnabled = parsed.connectionTracesEnabled;
  }
  if (Array.isArray(parsed.connectOnboardingOptOutAccounts)) {
    preferences.connectOnboardingOptOutAccounts = parsed.connectOnboardingOptOutAccounts.filter(
      (account): account is string => typeof account === "string",
    );
  }
  if (Array.isArray(parsed.collapsedProjectGroups)) {
    preferences.collapsedProjectGroups = parsed.collapsedProjectGroups.filter(
      (key): key is string => typeof key === "string",
    );
  }
  if (
    typeof parsed.connectDevicesSeenThrough === "object" &&
    parsed.connectDevicesSeenThrough !== null
  ) {
    preferences.connectDevicesSeenThrough = Object.fromEntries(
      Object.entries(parsed.connectDevicesSeenThrough).filter(
        (entry): entry is [string, number] => typeof entry[1] === "number",
      ),
    );
  }
  if (Array.isArray(parsed.hostPressureDismissals)) {
    preferences.hostPressureDismissals =
      parsed.hostPressureDismissals.filter(isHostPressureDismissal);
  }
  if (typeof parsed.dismissedStoreUpdate === "string") {
    preferences.dismissedStoreUpdate = parsed.dismissedStoreUpdate;
  }
  if (isReviewPromptHistory(parsed.reviewPrompt)) {
    preferences.reviewPrompt = parsed.reviewPrompt;
  }
  if (
    parsed.composerEnterBehavior === "send" ||
    parsed.composerEnterBehavior === "send-single-line" ||
    parsed.composerEnterBehavior === "newline"
  ) {
    preferences.composerEnterBehavior = parsed.composerEnterBehavior;
  }
  if (typeof parsed.showSkillsInSlashMenu === "boolean") {
    preferences.showSkillsInSlashMenu = parsed.showSkillsInSlashMenu;
  }
  if (isScreenReaderAnnouncements(parsed.screenReaderAnnouncements)) {
    preferences.screenReaderAnnouncements = parsed.screenReaderAnnouncements;
  }
  if (parsed.hardwareShortcuts !== undefined) {
    preferences.hardwareShortcuts = readHardwareShortcutOverrides(parsed.hardwareShortcuts);
  }
  if (parsed.followUpBehavior === "queue" || parsed.followUpBehavior === "steer") {
    preferences.followUpBehavior = parsed.followUpBehavior;
  }
  if (
    parsed.reviewDefaultSection === "branch-range" ||
    parsed.reviewDefaultSection === "working-tree" ||
    parsed.reviewDefaultSection === "latest-turn"
  ) {
    preferences.reviewDefaultSection = parsed.reviewDefaultSection;
  }
  if (typeof parsed.streamingHapticsEnabled === "boolean") {
    preferences.streamingHapticsEnabled = parsed.streamingHapticsEnabled;
  }
  if (typeof parsed.resizeImageAttachments === "boolean") {
    preferences.resizeImageAttachments = parsed.resizeImageAttachments;
  }
  if (typeof parsed.language === "string") preferences.language = parsed.language;
  if (typeof parsed.dictationEnabled === "boolean") {
    preferences.dictationEnabled = parsed.dictationEnabled;
  }
  if (typeof parsed.rawAudioEnabled === "boolean") {
    preferences.rawAudioEnabled = parsed.rawAudioEnabled;
  }
  if (parsed.speech !== undefined) preferences.speech = readSpeechPreferences(parsed.speech);
  if (Array.isArray(parsed.microphones)) {
    preferences.microphones = parsed.microphones.flatMap((entry): MicrophoneEntry[] => {
      if (typeof entry !== "object" || entry === null || !isMicrophoneKind(entry.kind)) return [];
      if (!("uid" in entry)) return [{ kind: entry.kind }];
      return typeof entry.uid === "string" && typeof entry.name === "string"
        ? [{ kind: entry.kind, uid: entry.uid, name: entry.name }]
        : [];
    });
  }
  if (typeof parsed.projectGroupingEnabled === "boolean") {
    preferences.projectGroupingEnabled = parsed.projectGroupingEnabled;
  }
  if (isProjectGroupingMode(parsed.projectGroupingMode)) {
    preferences.projectGroupingMode = parsed.projectGroupingMode;
  }
  if (
    typeof parsed.projectGroupingOverrides === "object" &&
    parsed.projectGroupingOverrides !== null
  ) {
    preferences.projectGroupingOverrides = Object.fromEntries(
      Object.entries(parsed.projectGroupingOverrides).flatMap(([key, mode]) =>
        isProjectGroupingMode(mode) ? [[key, mode]] : [],
      ),
    );
  }
  if (typeof parsed.loadBalancingEnabled === "boolean") {
    preferences.loadBalancingEnabled = parsed.loadBalancingEnabled;
  }
  if (typeof parsed.loadBalancingWeights === "object" && parsed.loadBalancingWeights !== null) {
    preferences.loadBalancingWeights = Object.fromEntries(
      Object.entries(parsed.loadBalancingWeights).filter(
        ([, weight]) => typeof weight === "number" && weight >= 0 && weight <= 100,
      ),
    );
  }
  if (isToolCallVisibility(parsed.toolCallVisibility)) {
    preferences.toolCallVisibility = parsed.toolCallVisibility;
  }
  if (typeof parsed.openThreadsAtLastUserMessage === "boolean") {
    preferences.openThreadsAtLastUserMessage = parsed.openThreadsAtLastUserMessage;
  }
  if (isThreadSwipePreferences(parsed.threadSwipes)) {
    preferences.threadSwipes = parsed.threadSwipes;
  }
  if (typeof parsed.threadRowLayout === "object" && parsed.threadRowLayout !== null) {
    preferences.threadRowLayout = Object.fromEntries(
      Object.entries(parsed.threadRowLayout).flatMap(([line, ids]) =>
        Array.isArray(ids) ? [[line, ids.filter((id) => typeof id === "string")]] : [],
      ),
    );
  }
  if (typeof parsed.threadRowLayoutSetAt === "string") {
    preferences.threadRowLayoutSetAt = parsed.threadRowLayoutSetAt;
  }
  if (typeof parsed.sidebarThreadGroupTint === "boolean") {
    preferences.sidebarThreadGroupTint = parsed.sidebarThreadGroupTint;
  }
  if (typeof parsed.workingShelfEnabled === "boolean") {
    preferences.workingShelfEnabled = parsed.workingShelfEnabled;
  }
  if (typeof parsed.boringSidebarEnabled === "boolean") {
    preferences.boringSidebarEnabled = parsed.boringSidebarEnabled;
  }
  if (typeof parsed.labsWarningAccepted === "boolean") {
    preferences.labsWarningAccepted = parsed.labsWarningAccepted;
  }
  if (typeof parsed.workflowQuestionKind === "string") {
    preferences.workflowQuestionKind = parsed.workflowQuestionKind;
  }
  if (typeof parsed.useLastProjectForNewThreads === "boolean") {
    preferences.useLastProjectForNewThreads = parsed.useLastProjectForNewThreads;
  }
  if (isThreadProject(parsed.lastThreadProject)) {
    preferences.lastThreadProject = parsed.lastThreadProject;
  }
  if (Array.isArray(parsed.modelFavorites)) {
    preferences.modelFavorites = parsed.modelFavorites.filter(
      (favorite) =>
        typeof favorite === "object" &&
        favorite !== null &&
        typeof favorite.provider === "string" &&
        favorite.provider.length > 0 &&
        typeof favorite.model === "string" &&
        favorite.model.trim().length > 0,
    );
  }
  if (typeof parsed.threadListSettledShelfExpanded === "boolean") {
    preferences.threadListSettledShelfExpanded = parsed.threadListSettledShelfExpanded;
  }
  if (typeof parsed.threadListSnoozedShelfExpanded === "boolean") {
    preferences.threadListSnoozedShelfExpanded = parsed.threadListSnoozedShelfExpanded;
  }
  if (typeof parsed.threadListWorkingShelfExpanded === "boolean") {
    preferences.threadListWorkingShelfExpanded = parsed.threadListWorkingShelfExpanded;
  }
  const uniqueKeys = (keys: readonly unknown[]) => [
    ...new Set(keys.filter((key): key is string => typeof key === "string" && key.length > 0)),
  ];
  if (Array.isArray(parsed.threadListCollapsedProjectFolders)) {
    preferences.threadListCollapsedProjectFolders = uniqueKeys(
      parsed.threadListCollapsedProjectFolders,
    );
  }
  if (Array.isArray(parsed.threadListToggledGroups)) {
    preferences.threadListToggledGroups = uniqueKeys(parsed.threadListToggledGroups);
  }
  if (isThreadListFilters(parsed.threadListFilters)) {
    preferences.threadListFilters = parsed.threadListFilters;
  }
  if (Array.isArray(parsed.threadSearchHistory)) {
    preferences.threadSearchHistory = readSearchQueryHistory(parsed.threadSearchHistory);
  }
  if (isPullRequestListPreferences(parsed.pullRequestListFilters)) {
    preferences.pullRequestListFilters = parsed.pullRequestListFilters;
  }
  if (isWorkspaceSelections(parsed.workspaceSelections)) {
    preferences.workspaceSelections = parsed.workspaceSelections;
  }
  if (Array.isArray(parsed.pullRequestSavedViews)) {
    preferences.pullRequestSavedViews = parsed.pullRequestSavedViews.filter(isPullRequestSavedView);
  }
  if (Array.isArray(parsed.issueSavedViews)) {
    preferences.issueSavedViews = parsed.issueSavedViews.filter(isIssueSavedView);
  }
  return preferences;
}

const make = Effect.fn("MobilePreferencesStore.make")(function* () {
  const database = yield* MobileDatabase.MobileDatabase;
  const secureStorage = yield* MobileSecureStorage.MobileSecureStorage;
  const lock = yield* Semaphore.make(1);
  const lastUpdatedAt = yield* Ref.make(0);
  // Last committed preferences, kept only after a clean read (a valid SQLite row, or no row and
  // no legacy key, with no fallback) or a SQLite write on top of one. Only this store writes
  // these keys.
  let clean: Preferences | null = null;

  const parsePayload = (raw: string | null): Preferences | null => {
    if (raw === null || !raw.trim()) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      console.warn(
        "[mobile-storage] ignored invalid JSON",
        new MobileStorageDecodeError({ key: PREFERENCES_KEY, cause }),
      );
      return null;
    }
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Preferences)
      : null;
  };

  const parseFallback = (raw: string | null): PreferencesFallback | null => {
    if (raw === null || !raw.trim()) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      console.warn(
        "[mobile-storage] ignored invalid JSON",
        new MobileStorageDecodeError({ key: PREFERENCES_FALLBACK_KEY, cause }),
      );
      return null;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("payload" in parsed) ||
      typeof parsed.payload !== "string" ||
      !("updatedAt" in parsed) ||
      typeof parsed.updatedAt !== "number"
    ) {
      return null;
    }
    const preferences = parsePayload(parsed.payload);
    return preferences === null
      ? null
      : { payload: parsed.payload, updatedAt: parsed.updatedAt, preferences };
  };

  const encode = Effect.fn("MobilePreferencesStore.encode")(function* (
    key: string,
    value: unknown,
  ) {
    return yield* encodeJson(value).pipe(
      Effect.mapError((cause) => new MobileStorageEncodeError({ key, cause })),
    );
  });

  const nextUpdatedAt = Ref.modify(lastUpdatedAt, (last) => {
    const next = Math.max(Date.now(), last + 1);
    return [next, next] as const;
  });

  const saveJson = Effect.fn("MobilePreferencesStore.saveJson")(function* (
    payload: string,
    updatedAt?: number,
    fallbackAbsent = false,
  ) {
    const timestamp = updatedAt ?? (yield* nextUpdatedAt);
    yield* Ref.update(lastUpdatedAt, (last) => Math.max(last, timestamp));
    const databaseResult = yield* Effect.result(database.savePreferencesJson(payload, timestamp));
    if (databaseResult._tag === "Failure") {
      yield* Effect.logWarning("Database unavailable; saving preferences to secure storage.").pipe(
        Effect.annotateLogs({ cause: databaseResult.failure }),
      );
      const fallback = yield* encode(PREFERENCES_FALLBACK_KEY, { payload, updatedAt: timestamp });
      yield* secureStorage.setItem(PREFERENCES_FALLBACK_KEY, fallback);
      return false;
    }
    if (fallbackAbsent) return true;
    yield* secureStorage
      .removeItem(PREFERENCES_FALLBACK_KEY)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove the mobile preferences fallback.").pipe(
            Effect.annotateLogs({ error }),
          ),
        ),
      );
    return true;
  });

  const readUnlocked = Effect.gen(function* () {
    const databaseResult = yield* Effect.result(database.loadPreferencesJson);
    const databaseAvailable = databaseResult._tag === "Success";
    const storedJson = databaseAvailable
      ? databaseResult.success
      : Option.none<MobileDatabase.StoredPreferencesJson>();
    if (databaseResult._tag === "Failure") {
      yield* Effect.logWarning("Database unavailable; loading fallback preferences.").pipe(
        Effect.annotateLogs({ cause: databaseResult.failure }),
      );
    }

    const fallbackResult = yield* Effect.result(secureStorage.getItem(PREFERENCES_FALLBACK_KEY));
    let fallbackJson: string | null = null;
    if (fallbackResult._tag === "Success") {
      fallbackJson = fallbackResult.success;
    } else if (Option.isNone(storedJson)) {
      return yield* fallbackResult.failure;
    } else {
      yield* Effect.logWarning("Could not inspect the mobile preferences fallback.").pipe(
        Effect.annotateLogs({ error: fallbackResult.failure }),
      );
    }

    const fallback = parseFallback(fallbackJson);
    const storedPreferences = Option.isSome(storedJson)
      ? parsePayload(storedJson.value.payload)
      : null;
    const fallbackIsNewer =
      fallback !== null &&
      (storedPreferences === null ||
        (Option.isSome(storedJson) && fallback.updatedAt > storedJson.value.updatedAt));

    let parsed: Preferences | null = null;
    if (fallbackIsNewer) {
      parsed = fallback.preferences;
      yield* Ref.update(lastUpdatedAt, (last) => Math.max(last, fallback.updatedAt));
      if (databaseAvailable) yield* saveJson(fallback.payload, fallback.updatedAt);
    } else if (storedPreferences !== null && Option.isSome(storedJson)) {
      parsed = storedPreferences;
      yield* Ref.update(lastUpdatedAt, (last) => Math.max(last, storedJson.value.updatedAt));
      if (fallbackJson !== null) {
        yield* secureStorage
          .removeItem(PREFERENCES_FALLBACK_KEY)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not remove a stale mobile preferences fallback.").pipe(
                Effect.annotateLogs({ error }),
              ),
            ),
          );
      }
    }

    let legacyAbsent = false;
    if (parsed === null) {
      const legacyJson = yield* secureStorage.getItem(PREFERENCES_KEY);
      legacyAbsent = legacyJson === null;
      const legacyPreferences = parsePayload(legacyJson);
      parsed = legacyPreferences;
      if (legacyJson !== null && legacyPreferences !== null && databaseAvailable) {
        yield* saveJson(legacyJson);
        yield* secureStorage
          .removeItem(PREFERENCES_KEY)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not remove migrated mobile preferences.").pipe(
                Effect.annotateLogs({ error }),
              ),
            ),
          );
      }
    }

    const preferences = parsed === null ? {} : sanitizePreferences(parsed);
    const fallbackAbsent = fallbackResult._tag === "Success" && fallbackJson === null;
    const freshInstall = databaseAvailable && Option.isNone(storedJson) && legacyAbsent;
    if (fallbackAbsent && (freshInstall || (parsed !== null && parsed === storedPreferences))) {
      clean = preferences;
    }
    return preferences;
  });

  const loadUnlocked = Effect.suspend(() =>
    clean === null ? readUnlocked : Effect.succeed(clean),
  );

  const load = lock
    .withPermits(1)(loadUnlocked)
    .pipe(Effect.mapError((cause) => new MobilePreferencesLoadError({ cause })));

  const update = Effect.fn("MobilePreferencesStore.update")(
    (transform: (current: Preferences) => Partial<Preferences>) =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            const current = yield* loadUnlocked;
            const wasClean = clean !== null;
            const patch = yield* Effect.try({
              try: () => transform(current),
              catch: (cause) => new MobilePreferencesSaveError({ cause }),
            });
            const next: Preferences = { ...current, ...patch };
            const payload = yield* encode(PREFERENCES_KEY, next);
            clean = null;
            const savedToDatabase = yield* saveJson(payload, undefined, wasClean);
            if (wasClean && savedToDatabase) {
              const stored = parsePayload(payload);
              clean = stored === null ? null : sanitizePreferences(stored);
            }
            return next;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isMobilePreferencesSaveError(cause) ? cause : new MobilePreferencesSaveError({ cause }),
          ),
        ),
  );

  return MobilePreferencesStore.of({
    load,
    update,
    savePatch: Effect.fn("MobilePreferencesStore.savePatch")((patch) => update(() => patch)),
  });
});

export const layer = Layer.effect(MobilePreferencesStore, make());
