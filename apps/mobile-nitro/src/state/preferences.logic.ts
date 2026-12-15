import {
  DEFAULT_THREAD_SWIPES,
  ThreadSwipePreferences,
} from "@t3tools/client-runtime/state/thread-list";
import { HostPressureDismissal } from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  PullRequestListControls,
  PullRequestSavedView,
} from "@t3tools/client-runtime/pull-request-list";
import { SavedViewIdentity } from "@t3tools/client-runtime/saved-views";
import { readSearchQueryHistory } from "@t3tools/client-runtime/search-query-history";
import {
  EnvironmentId,
  IssueInvolvement,
  IssueListSort,
  IssueListState,
  ProjectId,
  PullRequestMergeMethod,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import { ToolCallVisibility } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MOBILE_THEME_IDS, type MobileThemeId } from "@t3tools/shared/mobileTheme";

import { NAVIGATION_TAB_ORDER, type NavigationTab } from "../navigation/navigationTabs.ts";

// apps/mobile's lib/appearancePreferences.ts & lib/terminalPreferences.ts.
export const DEFAULT_BASE_FONT_SIZE = 16;
export const DEFAULT_BODY_LINE_HEIGHT = 23;
export const MIN_BASE_FONT_SIZE = 11;
export const MAX_BASE_FONT_SIZE = 22;
export const BASE_FONT_SIZE_STEP = 1;

export const DEFAULT_CODE_FONT_SIZE = 12;
export const DEFAULT_CODE_LINE_NUMBER_FONT_SIZE = 11;
export const DEFAULT_CODE_ROW_HEIGHT = 20;
export const MIN_CODE_FONT_SIZE = 8;
export const MAX_CODE_FONT_SIZE = 18;
export const CODE_FONT_SIZE_STEP = 1;

export const DEFAULT_TERMINAL_FONT_SIZE = 10.5;
export const TERMINAL_FONT_SIZE_STEP = 0.5;
export const MIN_TERMINAL_FONT_SIZE = 6;
export const MAX_TERMINAL_FONT_SIZE = 14;

export function normalizeBaseFontSize(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_BASE_FONT_SIZE;
  return Math.min(MAX_BASE_FONT_SIZE, Math.max(MIN_BASE_FONT_SIZE, Math.round(value)));
}

export function normalizeCodeFontSize(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_CODE_FONT_SIZE;
  return Math.min(MAX_CODE_FONT_SIZE, Math.max(MIN_CODE_FONT_SIZE, Math.round(value)));
}

export function normalizeTerminalFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_FONT_SIZE;
  const snapped = Math.round(value / TERMINAL_FONT_SIZE_STEP) * TERMINAL_FONT_SIZE_STEP;
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, snapped));
}

export function deriveCodeFontSize(baseFontSize: number): number {
  const scale = normalizeBaseFontSize(baseFontSize) / DEFAULT_BASE_FONT_SIZE;
  return normalizeCodeFontSize(Math.round(DEFAULT_CODE_FONT_SIZE * scale));
}

export function deriveTerminalFontSize(baseFontSize: number): number {
  const scale = normalizeBaseFontSize(baseFontSize) / DEFAULT_BASE_FONT_SIZE;
  return normalizeTerminalFontSize(Math.round(DEFAULT_TERMINAL_FONT_SIZE * scale * 2) / 2);
}

export interface ResolvedAppearance {
  readonly baseFontSize: number;
  readonly codeFontSize: number;
  readonly terminalFontSize: number;
  readonly codeWordBreak: boolean;
  readonly isCodeFontSizeCustom: boolean;
  readonly isTerminalFontSizeCustom: boolean;
}

export function resolveAppearance(preferences: {
  readonly baseFontSize: number;
  readonly codeFontSize: number | null;
  readonly terminalFontSize: number | null;
  readonly codeWordBreak: boolean;
}): ResolvedAppearance {
  const baseFontSize = normalizeBaseFontSize(preferences.baseFontSize);
  return {
    baseFontSize,
    codeFontSize:
      preferences.codeFontSize === null
        ? deriveCodeFontSize(baseFontSize)
        : normalizeCodeFontSize(preferences.codeFontSize),
    terminalFontSize:
      preferences.terminalFontSize === null
        ? deriveTerminalFontSize(baseFontSize)
        : normalizeTerminalFontSize(preferences.terminalFontSize),
    codeWordBreak: preferences.codeWordBreak,
    isCodeFontSizeCustom: preferences.codeFontSize !== null,
    isTerminalFontSizeCustom: preferences.terminalFontSize !== null,
  };
}

export interface ResolvedMarkdownFontSizes {
  readonly body: number;
  readonly bodyLineHeight: number;
  readonly headingSizes: readonly [number, number, number, number, number, number];
  readonly inlineCode: number;
  readonly codeBlock: number;
  readonly codeBlockLineHeight: number;
}

export function resolveMarkdownFontSizes(
  baseFontSize: number,
  customCodeFontSize?: number | null,
): ResolvedMarkdownFontSizes {
  const body = normalizeBaseFontSize(baseFontSize);
  const scale = body / DEFAULT_BASE_FONT_SIZE;
  const codeBlock =
    customCodeFontSize != null
      ? normalizeCodeFontSize(customCodeFontSize)
      : Math.max(10, Math.round(13 * scale));
  return {
    body,
    bodyLineHeight: Math.max(18, Math.round(DEFAULT_BODY_LINE_HEIGHT * scale)),
    headingSizes: [
      Math.max(16, Math.round(21 * scale)),
      Math.max(14, Math.round(19 * scale)),
      Math.max(13, Math.round(17 * scale)),
      Math.max(12, Math.round(15 * scale)),
      Math.max(12, Math.round(15 * scale)),
      Math.max(12, Math.round(15 * scale)),
    ],
    inlineCode: Math.max(9, Math.round(body * 0.9)),
    codeBlock,
    codeBlockLineHeight: codeBlock + 6,
  };
}

export interface ResolvedCodeSurfaceMetrics {
  readonly fontSize: number;
  readonly lineNumberFontSize: number;
  readonly rowHeight: number;
}

export function resolveCodeSurfaceMetrics(codeFontSize: number): ResolvedCodeSurfaceMetrics {
  const fontSize = normalizeCodeFontSize(codeFontSize);
  const scale = fontSize / DEFAULT_CODE_FONT_SIZE;
  return {
    fontSize,
    lineNumberFontSize: Math.max(8, Math.round(DEFAULT_CODE_LINE_NUMBER_FONT_SIZE * scale)),
    rowHeight: Math.max(14, Math.round(DEFAULT_CODE_ROW_HEIGHT * scale)),
  };
}

export const ThemePreference = Schema.Literals(["auto", "light", "dark"]);
export type ThemePreference = typeof ThemePreference.Type;

/** apps/mobile's color themes, including Android Material You. */
export const ThemeId = Schema.Literals(MOBILE_THEME_IDS);
export type ThemeId = MobileThemeId;

export const MobileFontId = Schema.Literals(["system", "dm-sans"]);
export type MobileFontId = typeof MobileFontId.Type;

export const MobileMonoFontId = Schema.Literals(["system", "meslo"]);
export type MobileMonoFontId = typeof MobileMonoFontId.Type;

export const AndroidNavigationStyle = Schema.Literals(["one-ui", "material"]);
export type AndroidNavigationStyle = typeof AndroidNavigationStyle.Type;

export function resolveAndroidNavigationStyle(
  preference: AndroidNavigationStyle | null | undefined,
  manufacturer: string | null,
): AndroidNavigationStyle {
  return preference ?? (manufacturer?.toLowerCase() === "samsung" ? "one-ui" : "material");
}

export function resolveMobileFontId(
  preference: MobileFontId | null | undefined,
  platformOs: string,
): MobileFontId {
  return preference ?? (platformOs === "android" ? "dm-sans" : "system");
}

export const FollowUpBehavior = Schema.Literals(["queue", "steer"]);
export type FollowUpBehavior = typeof FollowUpBehavior.Type;

/** apps/mobile's reviewDefaultSection: the diff a thread without its own pick opens on. */
export const ReviewDefaultSection = Schema.Literals([
  "branch-range",
  "working-tree",
  "latest-turn",
]);

/** apps/mobile's composerEnterBehavior: what Return does in the composer with a hardware keyboard. */
export const ComposerEnterBehavior = Schema.Literals(["send", "newline"]);
export type ComposerEnterBehavior = typeof ComposerEnterBehavior.Type;

export const MicrophoneKindSchema = Schema.Literals(["wired", "bluetooth", "builtIn", "carPlay"]);

export const MicrophoneEntrySchema = Schema.Union([
  Schema.Struct({
    kind: MicrophoneKindSchema,
    uid: Schema.String,
    name: Schema.String,
  }),
  Schema.Struct({
    kind: MicrophoneKindSchema,
  }),
]);
export type MicrophonePreferenceEntry = typeof MicrophoneEntrySchema.Type;

/** The PR list's environment and, per environment scope (`""` for all), its filters, as in apps/mobile. */
const PullRequestListPreferences = Schema.Struct({
  environmentId: Schema.NullOr(Schema.String),
  controls: Schema.Record(Schema.String, PullRequestListControls),
});

/** A saved issue list view, as apps/mobile stores it. */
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

/** The Chats list's environment and project filters, as apps/mobile saves them. */
const ThreadListFilters = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  projectKey: Schema.NullOr(Schema.String),
});

const ThreadProjectRef = Schema.Struct({
  environmentId: Schema.NonEmptyString,
  projectId: Schema.NonEmptyString,
});
export type ThreadProjectRef = typeof ThreadProjectRef.Type;

const NavigationTabSchema = Schema.Literals(NAVIGATION_TAB_ORDER);

const ThreadRowLayoutSchema = Schema.Record(Schema.String, Schema.Array(Schema.String));

const Preferences = Schema.Struct({
  /** The client `language` setting: a locale code or "system", as apps/mobile saves it. */
  language: Schema.String,
  theme: ThemePreference,
  lightThemeId: ThemeId,
  darkThemeId: ThemeId,
  toolCallVisibility: ToolCallVisibility,
  /** `null` follows the platform default (`system` on iOS, `dm-sans` on Android). */
  fontId: Schema.NullOr(MobileFontId),
  monoFontId: MobileMonoFontId,
  baseFontSize: Schema.Number,
  /** `null` derives from `baseFontSize`. */
  codeFontSize: Schema.NullOr(Schema.Number),
  codeWordBreak: Schema.Boolean,
  /** `null` derives from `baseFontSize`. */
  terminalFontSize: Schema.NullOr(Schema.Number),
  /** Android-only: `null` defaults to One UI on Samsung, Material elsewhere. */
  androidNavigationStyle: Schema.NullOr(AndroidNavigationStyle),
  followUpBehavior: FollowUpBehavior,
  reviewDefaultSection: ReviewDefaultSection,
  composerEnterBehavior: ComposerEnterBehavior,
  projectGroupingMode: SidebarProjectGroupingMode,
  threadListFilters: ThreadListFilters,
  /** Recent Chats searches, newest first, as apps/mobile saves them. */
  threadSearchHistory: Schema.Array(Schema.String),
  pullRequestListFilters: PullRequestListPreferences,
  pullRequestMergeMethod: Schema.NullOr(PullRequestMergeMethod),
  pullRequestSavedViews: Schema.Array(PullRequestSavedView),
  issueSavedViews: Schema.Array(IssueSavedView),
  /** The project picked for launches from an unbound scope's issues, by `launchProjectChoiceKey`. */
  issueLaunchProjects: Schema.Record(Schema.String, Schema.String),
  workingShelfEnabled: Schema.Boolean,
  boringSidebarEnabled: Schema.Boolean,
  /** Set once the Labs page's unstable-features warning is accepted. */
  labsWarningAccepted: Schema.Boolean,
  useLastProjectForNewThreads: Schema.Boolean,
  lastThreadProject: Schema.NullOr(ThreadProjectRef),
  navigationTabOrder: Schema.Array(NavigationTabSchema),
  hiddenNavigationTabs: Schema.Array(NavigationTabSchema),
  threadSwipes: ThreadSwipePreferences,
  threadRowLayout: ThreadRowLayoutSchema,
  connectionTracesEnabled: Schema.Boolean,
  threadListWorkingShelfExpanded: Schema.Boolean,
  threadListCollapsedProjectFolders: Schema.Array(Schema.String),
  /** Thread groups collapsed or expanded away from how their section starts. */
  threadListToggledGroups: Schema.Array(Schema.String),
  threadListSnoozedShelfExpanded: Schema.Boolean,
  threadListSettledShelfExpanded: Schema.Boolean,
  threadListStuckShelfExpanded: Schema.Boolean,
  /** Pipeline parents, as `environmentId:threadId`, that list all their steps. */
  threadListExpandedPipelines: Schema.Array(Schema.String),
  /** The pipeline last started from an issue, by name: ids differ per machine. */
  linearLastPipelineName: Schema.NullOr(Schema.String),
  /** The project picked for launches from an unbound team's issues, by `launchProjectChoiceKey`. */
  linearLaunchProjects: Schema.Record(Schema.String, Schema.String),
  /** Accounts that chose "Don't show this again" on the post-sign-in T3 Connect sheet. */
  connectOnboardingOptOutAccounts: Schema.Array(Schema.String),
  /** The chosen question kind filter on the Workflows Needs-you tab. */
  workflowQuestionKind: Schema.NullOr(Schema.String),
  /** Dismissed host pressure notices, per environment and pressure kind. */
  hostPressureDismissals: Schema.Array(HostPressureDismissal),
  /** Per-environment watermark of T3 Connect devices already noticed on this phone. */
  connectDevicesSeenThrough: Schema.Record(Schema.String, Schema.Number),
  /** apps/mobile's preferred microphone priority list. */
  microphones: Schema.Array(MicrophoneEntrySchema),
  dictationEnabled: Schema.Boolean,
  rawAudioEnabled: Schema.NullOr(Schema.Boolean),
  /** Whether iOS Live Activities / Android ongoing agent activity updates are enabled. */
  liveActivitiesEnabled: Schema.Boolean,
  /** Push only approvals, questions and failures; finished turns stay quiet. */
  notificationsOnlyWhenNeeded: Schema.Boolean,
  /** Whether haptic ticks play while assistant replies stream in. */
  streamingHapticsEnabled: Schema.Boolean,
  /** Scale attached images down to 2000px on the longest edge. */
  resizeImageAttachments: Schema.Boolean,
  /** Open a thread at its last user message instead of its end. */
  openThreadsAtLastUserMessage: Schema.Boolean,
  /** Fill usage limit bars from 0% to 100% used instead of draining remaining allowance. */
  usageLimitsShowUsed: Schema.Boolean,
});
export type Preferences = typeof Preferences.Type;

/** The RN app's defaults, so both clients start out alike. */
export const DEFAULT_PREFERENCES: Preferences = {
  language: "en",
  theme: "auto",
  lightThemeId: "t3-code",
  darkThemeId: "t3-code",
  toolCallVisibility: "showAll",
  fontId: null,
  monoFontId: "system",
  baseFontSize: DEFAULT_BASE_FONT_SIZE,
  codeFontSize: null,
  codeWordBreak: false,
  terminalFontSize: null,
  androidNavigationStyle: null,
  followUpBehavior: "steer",
  reviewDefaultSection: "branch-range",
  composerEnterBehavior: "send",
  projectGroupingMode: "repository",
  threadListFilters: { environmentId: null, projectKey: null },
  threadSearchHistory: [],
  pullRequestListFilters: { environmentId: null, controls: {} },
  pullRequestMergeMethod: null,
  pullRequestSavedViews: [],
  issueSavedViews: [],
  issueLaunchProjects: {},
  workingShelfEnabled: true,
  boringSidebarEnabled: false,
  labsWarningAccepted: false,
  useLastProjectForNewThreads: true,
  lastThreadProject: null,
  navigationTabOrder: [],
  hiddenNavigationTabs: [],
  threadSwipes: DEFAULT_THREAD_SWIPES,
  threadRowLayout: {},
  connectionTracesEnabled: true,
  threadListWorkingShelfExpanded: false,
  threadListCollapsedProjectFolders: [],
  threadListToggledGroups: [],
  threadListSnoozedShelfExpanded: false,
  threadListSettledShelfExpanded: false,
  threadListStuckShelfExpanded: false,
  threadListExpandedPipelines: [],
  linearLastPipelineName: null,
  linearLaunchProjects: {},
  connectOnboardingOptOutAccounts: [],
  workflowQuestionKind: null,
  hostPressureDismissals: [],
  connectDevicesSeenThrough: {},
  microphones: [],
  dictationEnabled: true,
  rawAudioEnabled: null,
  liveActivitiesEnabled: true,
  notificationsOnlyWhenNeeded: false,
  streamingHapticsEnabled: false,
  resizeImageAttachments: true,
  openThreadsAtLastUserMessage: false,
  usageLimitsShowUsed: false,
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Preferences));

const fieldOr = <A>(schema: Schema.Schema<A>, value: unknown, fallback: A): A =>
  Schema.is(schema)(value) ? value : fallback;

function decodeNavigationTabs(value: unknown): ReadonlyArray<NavigationTab> {
  if (!Array.isArray(value)) return [];
  return value.filter(Schema.is(NavigationTabSchema));
}

function decodeThreadRowLayout(value: unknown): Readonly<Record<string, ReadonlyArray<string>>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(([line, ids]) =>
      Array.isArray(ids) ? [[line, ids.filter((id): id is string => typeof id === "string")]] : [],
    ),
  );
}

function decodeUniqueKeys(value: unknown, fallback: ReadonlyArray<string>): ReadonlyArray<string> {
  if (!Array.isArray(value)) return fallback;
  return [
    ...new Set(value.filter((key): key is string => typeof key === "string" && key.length > 0)),
  ];
}

/** Reads a saved preferences file, keeping each valid field and defaulting the rest. */
export function decodePreferences(raw: string | undefined): Preferences {
  const parsed = raw === undefined ? Option.none() : decodeJson(raw);
  const record =
    Option.isSome(parsed) && typeof parsed.value === "object" && parsed.value !== null
      ? (parsed.value as Record<string, unknown>)
      : {};
  const rawTerminalSize = record.terminalFontSize;
  const terminalFontSize =
    typeof rawTerminalSize === "number" && Number.isFinite(rawTerminalSize)
      ? normalizeTerminalFontSize(rawTerminalSize)
      : null;
  const rawCodeSize = record.codeFontSize;
  const codeFontSize =
    typeof rawCodeSize === "number" && Number.isFinite(rawCodeSize)
      ? normalizeCodeFontSize(rawCodeSize)
      : null;
  return {
    language: fieldOr(Schema.String, record.language, DEFAULT_PREFERENCES.language),
    theme: fieldOr(ThemePreference, record.theme, DEFAULT_PREFERENCES.theme),
    lightThemeId: fieldOr(ThemeId, record.lightThemeId, DEFAULT_PREFERENCES.lightThemeId),
    darkThemeId: fieldOr(ThemeId, record.darkThemeId, DEFAULT_PREFERENCES.darkThemeId),
    toolCallVisibility: fieldOr(
      ToolCallVisibility,
      record.toolCallVisibility,
      DEFAULT_PREFERENCES.toolCallVisibility,
    ),
    fontId: fieldOr(Schema.NullOr(MobileFontId), record.fontId, DEFAULT_PREFERENCES.fontId),
    monoFontId: fieldOr(MobileMonoFontId, record.monoFontId, DEFAULT_PREFERENCES.monoFontId),
    baseFontSize: normalizeBaseFontSize(
      typeof record.baseFontSize === "number" ? record.baseFontSize : undefined,
    ),
    codeFontSize,
    codeWordBreak: fieldOr(Schema.Boolean, record.codeWordBreak, DEFAULT_PREFERENCES.codeWordBreak),
    terminalFontSize,
    androidNavigationStyle: fieldOr(
      Schema.NullOr(AndroidNavigationStyle),
      record.androidNavigationStyle,
      DEFAULT_PREFERENCES.androidNavigationStyle,
    ),
    followUpBehavior: fieldOr(
      FollowUpBehavior,
      record.followUpBehavior,
      DEFAULT_PREFERENCES.followUpBehavior,
    ),
    reviewDefaultSection: fieldOr(
      ReviewDefaultSection,
      record.reviewDefaultSection,
      DEFAULT_PREFERENCES.reviewDefaultSection,
    ),
    composerEnterBehavior: fieldOr(
      ComposerEnterBehavior,
      record.composerEnterBehavior,
      DEFAULT_PREFERENCES.composerEnterBehavior,
    ),
    projectGroupingMode: fieldOr(
      SidebarProjectGroupingMode,
      record.projectGroupingMode,
      DEFAULT_PREFERENCES.projectGroupingMode,
    ),
    threadListFilters: fieldOr(
      ThreadListFilters,
      record.threadListFilters,
      DEFAULT_PREFERENCES.threadListFilters,
    ),
    threadSearchHistory: readSearchQueryHistory(record.threadSearchHistory),
    pullRequestListFilters: fieldOr(
      PullRequestListPreferences,
      record.pullRequestListFilters,
      DEFAULT_PREFERENCES.pullRequestListFilters,
    ),
    pullRequestMergeMethod: fieldOr(
      Schema.NullOr(PullRequestMergeMethod),
      record.pullRequestMergeMethod,
      DEFAULT_PREFERENCES.pullRequestMergeMethod,
    ),
    // One unreadable view drops only itself, as apps/mobile's decoder does.
    pullRequestSavedViews: Array.isArray(record.pullRequestSavedViews)
      ? record.pullRequestSavedViews.filter(Schema.is(PullRequestSavedView))
      : DEFAULT_PREFERENCES.pullRequestSavedViews,
    issueSavedViews: Array.isArray(record.issueSavedViews)
      ? record.issueSavedViews.filter(Schema.is(IssueSavedView))
      : DEFAULT_PREFERENCES.issueSavedViews,
    issueLaunchProjects: fieldOr(
      Schema.Record(Schema.String, Schema.String),
      record.issueLaunchProjects,
      DEFAULT_PREFERENCES.issueLaunchProjects,
    ),
    workingShelfEnabled: fieldOr(
      Schema.Boolean,
      record.workingShelfEnabled,
      DEFAULT_PREFERENCES.workingShelfEnabled,
    ),
    boringSidebarEnabled: fieldOr(
      Schema.Boolean,
      record.boringSidebarEnabled,
      DEFAULT_PREFERENCES.boringSidebarEnabled,
    ),
    labsWarningAccepted: fieldOr(
      Schema.Boolean,
      record.labsWarningAccepted,
      DEFAULT_PREFERENCES.labsWarningAccepted,
    ),
    useLastProjectForNewThreads: fieldOr(
      Schema.Boolean,
      record.useLastProjectForNewThreads,
      DEFAULT_PREFERENCES.useLastProjectForNewThreads,
    ),
    lastThreadProject: fieldOr(
      Schema.NullOr(ThreadProjectRef),
      record.lastThreadProject,
      DEFAULT_PREFERENCES.lastThreadProject,
    ),
    navigationTabOrder: decodeNavigationTabs(record.navigationTabOrder),
    hiddenNavigationTabs: decodeNavigationTabs(record.hiddenNavigationTabs),
    threadSwipes: fieldOr(ThreadSwipePreferences, record.threadSwipes, DEFAULT_THREAD_SWIPES),
    threadRowLayout: decodeThreadRowLayout(record.threadRowLayout),
    connectionTracesEnabled: fieldOr(
      Schema.Boolean,
      record.connectionTracesEnabled,
      DEFAULT_PREFERENCES.connectionTracesEnabled,
    ),
    threadListWorkingShelfExpanded: fieldOr(
      Schema.Boolean,
      record.threadListWorkingShelfExpanded,
      DEFAULT_PREFERENCES.threadListWorkingShelfExpanded,
    ),
    threadListCollapsedProjectFolders: decodeUniqueKeys(
      record.threadListCollapsedProjectFolders,
      DEFAULT_PREFERENCES.threadListCollapsedProjectFolders,
    ),
    threadListToggledGroups: decodeUniqueKeys(
      record.threadListToggledGroups,
      DEFAULT_PREFERENCES.threadListToggledGroups,
    ),
    threadListSnoozedShelfExpanded: fieldOr(
      Schema.Boolean,
      record.threadListSnoozedShelfExpanded,
      DEFAULT_PREFERENCES.threadListSnoozedShelfExpanded,
    ),
    threadListSettledShelfExpanded: fieldOr(
      Schema.Boolean,
      record.threadListSettledShelfExpanded,
      DEFAULT_PREFERENCES.threadListSettledShelfExpanded,
    ),
    threadListStuckShelfExpanded: fieldOr(
      Schema.Boolean,
      record.threadListStuckShelfExpanded,
      DEFAULT_PREFERENCES.threadListStuckShelfExpanded,
    ),
    threadListExpandedPipelines: decodeUniqueKeys(
      record.threadListExpandedPipelines,
      DEFAULT_PREFERENCES.threadListExpandedPipelines,
    ),
    linearLastPipelineName: fieldOr(
      Schema.NullOr(Schema.String),
      record.linearLastPipelineName,
      DEFAULT_PREFERENCES.linearLastPipelineName,
    ),
    linearLaunchProjects: fieldOr(
      Schema.Record(Schema.String, Schema.String),
      record.linearLaunchProjects,
      DEFAULT_PREFERENCES.linearLaunchProjects,
    ),
    connectOnboardingOptOutAccounts: fieldOr(
      Schema.Array(Schema.String),
      record.connectOnboardingOptOutAccounts,
      DEFAULT_PREFERENCES.connectOnboardingOptOutAccounts,
    ),
    workflowQuestionKind: fieldOr(
      Schema.NullOr(Schema.String),
      record.workflowQuestionKind,
      DEFAULT_PREFERENCES.workflowQuestionKind,
    ),
    hostPressureDismissals: Array.isArray(record.hostPressureDismissals)
      ? record.hostPressureDismissals.filter(Schema.is(HostPressureDismissal))
      : DEFAULT_PREFERENCES.hostPressureDismissals,
    connectDevicesSeenThrough: fieldOr(
      Schema.Record(Schema.String, Schema.Number),
      record.connectDevicesSeenThrough,
      DEFAULT_PREFERENCES.connectDevicesSeenThrough,
    ),
    microphones: Array.isArray(record.microphones)
      ? record.microphones.filter(Schema.is(MicrophoneEntrySchema))
      : DEFAULT_PREFERENCES.microphones,
    dictationEnabled: fieldOr(
      Schema.Boolean,
      record.dictationEnabled,
      DEFAULT_PREFERENCES.dictationEnabled,
    ),
    rawAudioEnabled: fieldOr(Schema.NullOr(Schema.Boolean), record.rawAudioEnabled, null),
    liveActivitiesEnabled: fieldOr(
      Schema.Boolean,
      record.liveActivitiesEnabled,
      DEFAULT_PREFERENCES.liveActivitiesEnabled,
    ),
    notificationsOnlyWhenNeeded: fieldOr(
      Schema.Boolean,
      record.notificationsOnlyWhenNeeded,
      DEFAULT_PREFERENCES.notificationsOnlyWhenNeeded,
    ),
    streamingHapticsEnabled: fieldOr(
      Schema.Boolean,
      record.streamingHapticsEnabled,
      DEFAULT_PREFERENCES.streamingHapticsEnabled,
    ),
    resizeImageAttachments: fieldOr(
      Schema.Boolean,
      record.resizeImageAttachments,
      DEFAULT_PREFERENCES.resizeImageAttachments,
    ),
    openThreadsAtLastUserMessage: fieldOr(
      Schema.Boolean,
      record.openThreadsAtLastUserMessage,
      DEFAULT_PREFERENCES.openThreadsAtLastUserMessage,
    ),
    usageLimitsShowUsed: fieldOr(
      Schema.Boolean,
      record.usageLimitsShowUsed,
      DEFAULT_PREFERENCES.usageLimitsShowUsed,
    ),
  };
}

export const encodePreferences = (preferences: Preferences): string => encodeJson(preferences);
