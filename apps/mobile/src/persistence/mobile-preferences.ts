import { ThreadSwipePreferences } from "@t3tools/client-runtime/state/thread-list";
import { ReadAloudSettings } from "@t3tools/contracts";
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
import {
  HostPressureDismissal,
  type HostPressureDismissals,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  EnvironmentId,
  IssueInvolvement,
  IssueListSort,
  IssueListState,
  ProjectId,
  type ProviderInstanceId,
  PullRequestMergeMethod,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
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

const PREFERENCES_KEY = "t3code.preferences";
const PREFERENCES_FALLBACK_KEY = "t3code.preferences.fallback";

let cachedEncodeJson:
  | ReturnType<
      typeof Schema.encodeUnknownEffect<
        ReturnType<typeof Schema.fromJsonString<typeof Schema.Unknown>>
      >
    >
  | undefined;
const encodeJson = (value: unknown) =>
  (cachedEncodeJson ??= Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown)))(value);

export { type PullRequestListControls, type PullRequestSavedView };

export interface IssueSavedView {
  readonly id: string;
  readonly name: string;
  readonly query: string;
  readonly state: IssueListState;
  readonly involvement: IssueInvolvement;
  readonly sort: IssueListSort;
  readonly labels: ReadonlyArray<string>;
  readonly assignee: { readonly login: string; readonly name: string | null } | null;
  readonly projectId?: ProjectId | undefined;
  readonly projectEnvironmentId?: EnvironmentId | undefined;
}

export interface ThreadListFilters {
  readonly environmentId: EnvironmentId | null;
  readonly projectKey: string | null;
}

export interface PullRequestListPreferences {
  readonly environmentId: string | null;
  readonly controls: Readonly<Record<string, PullRequestListControls>>;
}

/**
 * The page each workspace tab last showed, reopened when the tab returns with columns. `key` is
 * that page's route key: reopening under the same key reuses the screen a tab kept mounted.
 */
export interface WorkspaceSelections {
  readonly threads?:
    | {
        readonly environmentId: string;
        readonly threadId: string;
        readonly key?: string | undefined;
      }
    | undefined;
  readonly pullRequests?:
    | {
        readonly environmentId: string;
        readonly projectId: string;
        readonly repository: string;
        readonly number: number;
        readonly host?: string | undefined;
        readonly key?: string | undefined;
      }
    | undefined;
  readonly issues?:
    | {
        readonly environmentId: string;
        readonly projectId: string;
        readonly tracker: string;
        readonly host?: string | undefined;
        readonly scope: string;
        readonly issueKey: string;
        readonly key?: string | undefined;
      }
    | undefined;
  readonly settings?: string | undefined;
  readonly settingsKey?: string | undefined;
  /** A draft the threads tab showed after its last chat; only meaningful in its session. */
  readonly threadsDraft?: { readonly key: string; readonly params: unknown } | undefined;
}

export interface PullRequestActivityVisibility {
  readonly bots: boolean;
  readonly resolved: boolean;
}

interface ThreadProject {
  readonly environmentId: string;
  readonly projectId: string;
}

// Build preference validators lazily so cold start does not evaluate unused contract schemas
// (pullRequest, readAloud, speech, resourceTelemetry) when those fields are absent.
let cachedIsThreadSwipePreferences:
  | ((input: unknown) => input is ThreadSwipePreferences)
  | undefined;
const isThreadSwipePreferences = (input: unknown): input is ThreadSwipePreferences =>
  input !== undefined &&
  (cachedIsThreadSwipePreferences ??= Schema.is(ThreadSwipePreferences))(input);

let cachedIsPullRequestSavedView: ((input: unknown) => input is PullRequestSavedView) | undefined;
const isPullRequestSavedView = (input: unknown): input is PullRequestSavedView =>
  (cachedIsPullRequestSavedView ??= Schema.is(PullRequestSavedView))(input);

let cachedIsIssueSavedView: ((input: unknown) => input is IssueSavedView) | undefined;
const isIssueSavedView = (input: unknown): input is IssueSavedView => {
  cachedIsIssueSavedView ??= Schema.is(
    Schema.Struct({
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
    }),
  ) as (input: unknown) => input is IssueSavedView;
  return cachedIsIssueSavedView(input);
};

let cachedIsHostPressureDismissal: ((input: unknown) => input is HostPressureDismissal) | undefined;
const isHostPressureDismissal = (input: unknown): input is HostPressureDismissal =>
  (cachedIsHostPressureDismissal ??= Schema.is(HostPressureDismissal))(input);

const isNonBlankTrimmed = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value;

const isThreadListFilters = (input: unknown): input is ThreadListFilters => {
  if (typeof input !== "object" || input === null) return false;
  const candidate = input as { readonly environmentId?: unknown; readonly projectKey?: unknown };
  return (
    (candidate.environmentId === null || isNonBlankTrimmed(candidate.environmentId)) &&
    (candidate.projectKey === null || typeof candidate.projectKey === "string")
  );
};

const isPullRequestActivityVisibility = (input: unknown): input is PullRequestActivityVisibility =>
  typeof input === "object" &&
  input !== null &&
  typeof (input as { readonly bots?: unknown }).bots === "boolean" &&
  typeof (input as { readonly resolved?: unknown }).resolved === "boolean";

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

const isWorkspaceSelections = (input: unknown): input is WorkspaceSelections => {
  if (typeof input !== "object" || input === null) return false;
  const candidate = input as Record<string, unknown>;
  if (!isOptionalString(candidate.settings) || !isOptionalString(candidate.settingsKey)) {
    return false;
  }
  if (candidate.threads !== undefined) {
    if (typeof candidate.threads !== "object" || candidate.threads === null) return false;
    const t = candidate.threads as Record<string, unknown>;
    if (
      typeof t.environmentId !== "string" ||
      typeof t.threadId !== "string" ||
      !isOptionalString(t.key)
    ) {
      return false;
    }
  }
  if (candidate.pullRequests !== undefined) {
    if (typeof candidate.pullRequests !== "object" || candidate.pullRequests === null) return false;
    const p = candidate.pullRequests as Record<string, unknown>;
    if (
      typeof p.environmentId !== "string" ||
      typeof p.projectId !== "string" ||
      typeof p.repository !== "string" ||
      typeof p.number !== "number" ||
      !isOptionalString(p.host) ||
      !isOptionalString(p.key)
    ) {
      return false;
    }
  }
  if (candidate.issues !== undefined) {
    if (typeof candidate.issues !== "object" || candidate.issues === null) return false;
    const i = candidate.issues as Record<string, unknown>;
    if (
      typeof i.environmentId !== "string" ||
      typeof i.projectId !== "string" ||
      typeof i.tracker !== "string" ||
      !isOptionalString(i.host) ||
      typeof i.scope !== "string" ||
      typeof i.issueKey !== "string" ||
      !isOptionalString(i.key)
    ) {
      return false;
    }
  }
  if (candidate.threadsDraft !== undefined) {
    if (typeof candidate.threadsDraft !== "object" || candidate.threadsDraft === null) return false;
    const d = candidate.threadsDraft as Record<string, unknown>;
    if (typeof d.key !== "string") return false;
  }
  return true;
};

let cachedIsPullRequestListPreferences:
  | ((input: unknown) => input is PullRequestListPreferences)
  | undefined;
const isPullRequestListPreferences = (input: unknown): input is PullRequestListPreferences => {
  if (input === undefined) return false;
  cachedIsPullRequestListPreferences ??= Schema.is(
    Schema.Struct({
      environmentId: Schema.NullOr(Schema.String),
      controls: Schema.Record(Schema.String, PullRequestListControls),
    }),
  );
  return cachedIsPullRequestListPreferences(input);
};

const isThreadProject = (input: unknown): input is ThreadProject =>
  typeof input === "object" &&
  input !== null &&
  typeof (input as { readonly environmentId?: unknown }).environmentId === "string" &&
  (input as { readonly environmentId: string }).environmentId.length > 0 &&
  typeof (input as { readonly projectId?: unknown }).projectId === "string" &&
  (input as { readonly projectId: string }).projectId.length > 0;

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
  /** Unset means on: crash reports are sent unless the user turns them off. */
  readonly crashReportsEnabled?: boolean;
  /** Unset means on: connection traces are sent unless the user turns them off. */
  readonly connectionTracesEnabled?: boolean;
  readonly connectOnboardingOptOutAccounts?: ReadonlyArray<string>;
  readonly collapsedProjectGroups?: readonly string[];
  readonly dismissedDatabaseStorageNotices?: readonly string[];
  /** Per host, when the newest T3 Connect device this phone has announced first signed in. */
  readonly connectDevicesSeenThrough?: Readonly<Record<string, number>>;
  readonly hostPressureDismissals?: HostPressureDismissals;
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
  readonly boringSidebarEnabled?: boolean;
  /** Set once the Labs page's unstable-features warning is accepted. */
  readonly labsWarningAccepted?: boolean;
  /** The kind of question the Workflows tab's Needs you list was last narrowed to. */
  readonly workflowQuestionKind?: string;
  readonly useLastProjectForNewThreads?: boolean;
  readonly lastThreadProject?: ThreadProject;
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

let cachedIsMobilePreferencesSaveError:
  | ((input: unknown) => input is MobilePreferencesSaveError)
  | undefined;
const isMobilePreferencesSaveError = (input: unknown): input is MobilePreferencesSaveError =>
  (cachedIsMobilePreferencesSaveError ??= Schema.is(MobilePreferencesSaveError))(input);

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

let cachedIsReadAloudSettings: ((input: unknown) => input is ReadAloudSettings) | undefined;
const isReadAloudSettings = (input: unknown): input is ReadAloudSettings =>
  input !== undefined && (cachedIsReadAloudSettings ??= Schema.is(ReadAloudSettings))(input);

const isToolCallVisibility = (input: unknown): input is ToolCallVisibility =>
  input === "showAll" || input === "hideSuccessful" || input === "hideAll" || input === "zen";

let cachedIsPullRequestMergeMethod:
  | ((input: unknown) => input is PullRequestMergeMethod)
  | undefined;
const isPullRequestMergeMethod = (input: unknown): input is PullRequestMergeMethod =>
  input !== undefined &&
  (cachedIsPullRequestMergeMethod ??= Schema.is(PullRequestMergeMethod))(input);

function sanitizePreferences(parsed: Preferences): Preferences {
  const preferences: {
    readAloud?: ReadAloudSettings;
    navigationTabOrder?: readonly string[];
    hiddenNavigationTabs?: readonly string[];
    sharedSlotTab?: "pullRequests" | "issues";
    pullRequestHideTestFiles?: boolean;
    pullRequestHideViewedFiles?: boolean;
    pullRequestActivityVisibility?: PullRequestActivityVisibility;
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
    crashReportsEnabled?: boolean;
    connectionTracesEnabled?: boolean;
    connectOnboardingOptOutAccounts?: ReadonlyArray<string>;
    collapsedProjectGroups?: readonly string[];
    dismissedDatabaseStorageNotices?: readonly string[];
    connectDevicesSeenThrough?: Readonly<Record<string, number>>;
    hostPressureDismissals?: HostPressureDismissals;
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
    boringSidebarEnabled?: boolean;
    labsWarningAccepted?: boolean;
    workflowQuestionKind?: string;
    useLastProjectForNewThreads?: boolean;
    lastThreadProject?: ThreadProject;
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
  if (Array.isArray(parsed.dismissedDatabaseStorageNotices)) {
    preferences.dismissedDatabaseStorageNotices = parsed.dismissedDatabaseStorageNotices.filter(
      (value): value is string => typeof value === "string",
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
      parsed.hostPressureDismissals.length === 0
        ? []
        : parsed.hostPressureDismissals.filter(isHostPressureDismissal);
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
    preferences.pullRequestSavedViews =
      parsed.pullRequestSavedViews.length === 0
        ? []
        : parsed.pullRequestSavedViews.filter(isPullRequestSavedView);
  }
  if (Array.isArray(parsed.issueSavedViews)) {
    preferences.issueSavedViews =
      parsed.issueSavedViews.length === 0 ? [] : parsed.issueSavedViews.filter(isIssueSavedView);
  }
  return preferences;
}

const make = Effect.fn("MobilePreferencesStore.make")(function* () {
  const database = yield* MobileDatabase.MobileDatabase;
  const secureStorage = yield* MobileSecureStorage.MobileSecureStorage;
  const lock = yield* Semaphore.make(1);
  const lastUpdatedAt = yield* Ref.make(0);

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
      return;
    }
    yield* secureStorage
      .removeItem(PREFERENCES_FALLBACK_KEY)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove the mobile preferences fallback.").pipe(
            Effect.annotateLogs({ error }),
          ),
        ),
      );
  });

  const loadUnlocked = Effect.gen(function* () {
    const [databaseResult, fallbackResult] = yield* Effect.all(
      [
        Effect.result(database.loadPreferencesJson),
        Effect.result(secureStorage.getItem(PREFERENCES_FALLBACK_KEY)),
      ],
      { concurrency: "unbounded" },
    );
    const databaseAvailable = databaseResult._tag === "Success";
    const storedJson = databaseAvailable
      ? databaseResult.success
      : Option.none<MobileDatabase.StoredPreferencesJson>();
    if (databaseResult._tag === "Failure") {
      yield* Effect.logWarning("Database unavailable; loading fallback preferences.").pipe(
        Effect.annotateLogs({ cause: databaseResult.failure }),
      );
    }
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

    if (parsed === null) {
      const legacyJson = yield* secureStorage.getItem(PREFERENCES_KEY);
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

    return parsed === null ? {} : sanitizePreferences(parsed);
  });

  const load = lock
    .withPermits(1)(loadUnlocked)
    .pipe(Effect.mapError((cause) => new MobilePreferencesLoadError({ cause })));

  const update = Effect.fn("MobilePreferencesStore.update")(
    (transform: (current: Preferences) => Partial<Preferences>) =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            const current = yield* loadUnlocked;
            const patch = yield* Effect.try({
              try: () => transform(current),
              catch: (cause) => new MobilePreferencesSaveError({ cause }),
            });
            const next: Preferences = { ...current, ...patch };
            const payload = yield* encode(PREFERENCES_KEY, next);
            yield* saveJson(payload);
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
