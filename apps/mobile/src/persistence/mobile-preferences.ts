import { ThreadSwipePreferences } from "@t3tools/client-runtime/state/thread-list";
import {
  decodeUsagePagePreferences,
  type UsagePagePreferences,
} from "@t3tools/client-runtime/usage-preferences";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueInvolvement, IssueListSort, IssueListState } from "@t3tools/contracts/issue";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import {
  SandboxConnectionRetentionDays,
  type SidebarProjectGroupingMode,
  ToolCallVisibility,
} from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { SavedViewIdentity } from "@t3tools/client-runtime/saved-views";
import { readSearchQueryHistory } from "@t3tools/client-runtime/search-query-history";
import type { SandboxNameStyle } from "@t3tools/contracts/sandbox";
import type { SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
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
import type { MobileFontId, MobileMonoFontId } from "../lib/fontFamilies";
import type { ComposerEnterBehavior } from "../lib/composerEnterBehavior";
import type { FollowUpBehavior } from "../lib/followUpBehavior";
import type { ReviewDefaultSection } from "../features/review/reviewModel";
import { isMicrophoneKind, type MicrophoneEntry } from "../lib/microphonePriority";
import { MOBILE_THEME_IDS, type MobileThemeId, type MobileThemeMode } from "../lib/mobileTheme";
import * as MobileDatabase from "./mobile-database";
import * as MobileSecureStorage from "./mobile-secure-storage";
import { MobileStorageDecodeError, MobileStorageEncodeError } from "./mobile-storage";

const isSandboxConnectionRetentionDays = Schema.is(SandboxConnectionRetentionDays);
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
  readonly themeId?: MobileThemeId;
  readonly lightThemeId?: MobileThemeId;
  readonly darkThemeId?: MobileThemeId;
  readonly themeMode?: MobileThemeMode;
  readonly androidNavigationStyle?: AndroidNavigationStyle;
  readonly baseFontSize?: number;
  readonly fontId?: MobileFontId;
  readonly monoFontId?: MobileMonoFontId;
  readonly terminalFontSize?: number | null;
  readonly markdownFontSize?: number;
  readonly codeFontSize?: number | null;
  readonly codeWordBreak?: boolean;
  readonly usageLimitsShowUsed?: boolean;
  readonly mathRenderingEnabled?: boolean;
  /** Unset means runes. */
  readonly sandboxNameStyle?: SandboxNameStyle;
  readonly sandboxNameScript?: SandboxNameScript;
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
  readonly openedWrapped2026?: boolean;
  readonly reviewPrompt?: ReviewPromptHistory;
  /** Hardware-keyboard Return behavior in the composer. */
  readonly composerEnterBehavior?: ComposerEnterBehavior;
  readonly followUpBehavior?: FollowUpBehavior;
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
  readonly projectGroupingEnabled?: boolean;
  readonly projectGroupingMode?: SidebarProjectGroupingMode;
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
  /** Lists threads by project, like the web client's `sidebarSortThreadsByProject`. */
  readonly sortThreadsByProject?: boolean;
  readonly boringSidebarEnabled?: boolean;
  readonly foldBackgroundUpdates?: boolean;
  /** Set once the Labs page's experimental-features notice is dismissed. */
  readonly labsWarningAccepted?: boolean;
  /** The kind of question the Workflows tab's Needs you list was last narrowed to. */
  readonly workflowQuestionKind?: string;
  /** An sbxctl control plane to manage sandboxes through, in place of a host's own `sbx`. */
  readonly sandboxControlPlaneUrl?: string;
  /** Preferred sandbox profile name on this device. Empty/unset follows the host or control plane default. */
  readonly sandboxDefaultProfile?: string;
  /** Days a saved sandbox connection may go unused before it is removed; null keeps them. Unset is 3. */
  readonly sandboxConnectionRetentionDays?: number | null;
  /** The environment whose server sandbox requests go through. Unset picks a connected one. */
  readonly sandboxHostEnvironmentId?: string;
  /** Saved environments known to be sandboxes, by environment id, with each sandbox's name. */
  readonly sandboxEnvironments?: Readonly<Record<string, string>>;
  /** Saved sandbox environment ids known to be deleted on the control plane, kept while local chats remain. */
  readonly deletedSandboxEnvironmentIds?: readonly string[];
  /** The profile last used for a new sandbox, by project repository (or project id). */
  readonly sandboxProfileByProject?: Readonly<Record<string, string>>;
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
  readonly usagePagePreferences?: UsagePagePreferences;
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
const isToolCallVisibility = Schema.is(ToolCallVisibility);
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
    themeId?: MobileThemeId;
    lightThemeId?: MobileThemeId;
    darkThemeId?: MobileThemeId;
    themeMode?: MobileThemeMode;
    androidNavigationStyle?: AndroidNavigationStyle;
    baseFontSize?: number;
    fontId?: MobileFontId;
    monoFontId?: MobileMonoFontId;
    terminalFontSize?: number | null;
    markdownFontSize?: number;
    codeFontSize?: number | null;
    codeWordBreak?: boolean;
    usageLimitsShowUsed?: boolean;
    mathRenderingEnabled?: boolean;
    sandboxNameStyle?: SandboxNameStyle;
    sandboxNameScript?: SandboxNameScript;
    crashReportsEnabled?: boolean;
    connectionTracesEnabled?: boolean;
    connectOnboardingOptOutAccounts?: ReadonlyArray<string>;
    collapsedProjectGroups?: readonly string[];
    connectDevicesSeenThrough?: Readonly<Record<string, number>>;
    hostPressureDismissals?: HostPressureDismissals;
    dismissedStoreUpdate?: string;
    openedWrapped2026?: boolean;
    reviewPrompt?: ReviewPromptHistory;
    composerEnterBehavior?: ComposerEnterBehavior;
    followUpBehavior?: FollowUpBehavior;
    reviewDefaultSection?: ReviewDefaultSection;
    streamingHapticsEnabled?: boolean;
    resizeImageAttachments?: boolean;
    language?: string;
    microphones?: ReadonlyArray<MicrophoneEntry>;
    dictationEnabled?: boolean;
    rawAudioEnabled?: boolean;
    projectGroupingEnabled?: boolean;
    projectGroupingMode?: SidebarProjectGroupingMode;
    toolCallVisibility?: ToolCallVisibility;
    openThreadsAtLastUserMessage?: boolean;
    threadSwipes?: ThreadSwipePreferences;
    threadRowLayout?: Readonly<Record<string, ReadonlyArray<string>>>;
    threadRowLayoutSetAt?: string;
    sidebarThreadGroupTint?: boolean;
    workingShelfEnabled?: boolean;
    sortThreadsByProject?: boolean;
    boringSidebarEnabled?: boolean;
    foldBackgroundUpdates?: boolean;
    labsWarningAccepted?: boolean;
    workflowQuestionKind?: string;
    sandboxControlPlaneUrl?: string;
    sandboxDefaultProfile?: string;
    sandboxConnectionRetentionDays?: number | null;
    sandboxHostEnvironmentId?: string;
    sandboxEnvironments?: Readonly<Record<string, string>>;
    deletedSandboxEnvironmentIds?: readonly string[];
    sandboxProfileByProject?: Readonly<Record<string, string>>;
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
    usagePagePreferences?: UsagePagePreferences;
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
  if (
    typeof parsed.themeId === "string" &&
    (MOBILE_THEME_IDS as readonly string[]).includes(parsed.themeId)
  ) {
    preferences.themeId = parsed.themeId as MobileThemeId;
  }
  if (
    typeof parsed.lightThemeId === "string" &&
    (MOBILE_THEME_IDS as readonly string[]).includes(parsed.lightThemeId)
  ) {
    preferences.lightThemeId = parsed.lightThemeId as MobileThemeId;
  }
  if (
    typeof parsed.darkThemeId === "string" &&
    (MOBILE_THEME_IDS as readonly string[]).includes(parsed.darkThemeId)
  ) {
    preferences.darkThemeId = parsed.darkThemeId as MobileThemeId;
  }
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
  if (typeof parsed.usageLimitsShowUsed === "boolean")
    preferences.usageLimitsShowUsed = parsed.usageLimitsShowUsed;
  if (typeof parsed.mathRenderingEnabled === "boolean")
    preferences.mathRenderingEnabled = parsed.mathRenderingEnabled;
  if (
    parsed.sandboxNameStyle === "adjective-animal" ||
    parsed.sandboxNameStyle === "color-noun" ||
    parsed.sandboxNameStyle === "norse"
  ) {
    preferences.sandboxNameStyle = parsed.sandboxNameStyle;
  }
  if (parsed.sandboxNameScript === "runes" || parsed.sandboxNameScript === "latin") {
    preferences.sandboxNameScript = parsed.sandboxNameScript;
  }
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
  if (typeof parsed.openedWrapped2026 === "boolean") {
    preferences.openedWrapped2026 = parsed.openedWrapped2026;
  }
  if (isReviewPromptHistory(parsed.reviewPrompt)) {
    preferences.reviewPrompt = parsed.reviewPrompt;
  }
  if (parsed.composerEnterBehavior === "send" || parsed.composerEnterBehavior === "newline") {
    preferences.composerEnterBehavior = parsed.composerEnterBehavior;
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
  if (
    parsed.projectGroupingMode === "repository" ||
    parsed.projectGroupingMode === "repository_path" ||
    parsed.projectGroupingMode === "separate"
  ) {
    preferences.projectGroupingMode = parsed.projectGroupingMode;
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
  if (typeof parsed.sortThreadsByProject === "boolean") {
    preferences.sortThreadsByProject = parsed.sortThreadsByProject;
  }
  if (typeof parsed.boringSidebarEnabled === "boolean") {
    preferences.boringSidebarEnabled = parsed.boringSidebarEnabled;
  }
  if (typeof parsed.foldBackgroundUpdates === "boolean") {
    preferences.foldBackgroundUpdates = parsed.foldBackgroundUpdates;
  }
  if (typeof parsed.labsWarningAccepted === "boolean") {
    preferences.labsWarningAccepted = parsed.labsWarningAccepted;
  }
  if (typeof parsed.workflowQuestionKind === "string") {
    preferences.workflowQuestionKind = parsed.workflowQuestionKind;
  }
  if (typeof parsed.sandboxControlPlaneUrl === "string") {
    preferences.sandboxControlPlaneUrl = parsed.sandboxControlPlaneUrl;
  }
  if (typeof parsed.sandboxDefaultProfile === "string") {
    preferences.sandboxDefaultProfile = parsed.sandboxDefaultProfile;
  }
  if (isSandboxConnectionRetentionDays(parsed.sandboxConnectionRetentionDays)) {
    preferences.sandboxConnectionRetentionDays = parsed.sandboxConnectionRetentionDays;
  }
  if (typeof parsed.sandboxHostEnvironmentId === "string") {
    preferences.sandboxHostEnvironmentId = parsed.sandboxHostEnvironmentId;
  }
  if (typeof parsed.sandboxEnvironments === "object" && parsed.sandboxEnvironments !== null) {
    preferences.sandboxEnvironments = Object.fromEntries(
      Object.entries(parsed.sandboxEnvironments).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
      ),
    );
  }
  if (Array.isArray(parsed.deletedSandboxEnvironmentIds)) {
    preferences.deletedSandboxEnvironmentIds = [
      ...new Set(
        parsed.deletedSandboxEnvironmentIds.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        ),
      ),
    ];
  }
  if (
    typeof parsed.sandboxProfileByProject === "object" &&
    parsed.sandboxProfileByProject !== null
  ) {
    preferences.sandboxProfileByProject = Object.fromEntries(
      Object.entries(parsed.sandboxProfileByProject).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
      ),
    );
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
  if (
    typeof parsed.usagePagePreferences === "object" &&
    parsed.usagePagePreferences !== null &&
    !Array.isArray(parsed.usagePagePreferences)
  ) {
    preferences.usagePagePreferences = decodeUsagePagePreferences(parsed.usagePagePreferences);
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
