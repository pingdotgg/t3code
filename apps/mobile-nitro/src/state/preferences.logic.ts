import { readHardwareShortcutOverrides } from "@t3tools/client-runtime/hardware-shortcuts";
import {
  DEFAULT_THREAD_SWIPES,
  ThreadSwipePreferences,
} from "@t3tools/client-runtime/state/thread-list";
import { ReviewPromptHistory } from "@t3tools/client-runtime/app-store";
import { HostPressureDismissal } from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  PullRequestListControls,
  PullRequestSavedView,
} from "@t3tools/client-runtime/pull-request-list";
import {
  DEFAULT_SPEECH_PREFERENCES,
  readSpeechPreferences,
  SpeechPreferences,
} from "@t3tools/client-runtime/speech-preferences";
import { SavedViewIdentity } from "@t3tools/client-runtime/saved-views";
import { readSearchQueryHistory } from "@t3tools/client-runtime/search-query-history";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueInvolvement, IssueListSort, IssueListState } from "@t3tools/contracts/issue";
import { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import {
  DiffColorScheme,
  EffortDisplay,
  LoadBalancingWeights,
  ScreenReaderAnnouncements,
  SidebarProjectGroupingMode,
  TimestampFormat,
  ToolCallVisibility,
} from "@t3tools/contracts/settings";
import { HomeProjectSortOrder } from "@t3tools/client-runtime/state/home-project-scopes";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  MOBILE_THEME_IDS,
  type MobileThemeId,
  normalizeThemeContrast,
  readSavedMobileThemes,
} from "@t3tools/shared/mobileTheme";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";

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

/** apps/mobile's color themes, including Android Material You and those added on this device. */
export const ThemeId = Schema.Union([
  Schema.Literals(MOBILE_THEME_IDS),
  Schema.TemplateLiteral(["custom:", Schema.String]),
]);
export type ThemeId = MobileThemeId;

export const MobileFontId = Schema.Literals(["system", "dm-sans"]);
export type MobileFontId = typeof MobileFontId.Type;

export const MobileMonoFontId = Schema.Literals(["system", "meslo"]);
export type MobileMonoFontId = typeof MobileMonoFontId.Type;

export const MobilePromptFontId = Schema.Literals(["system", "dm-sans", "meslo"]);
export type MobilePromptFontId = typeof MobilePromptFontId.Type;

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
export const ComposerEnterBehavior = Schema.Literals(["send", "send-single-line", "newline"]);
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
  /** Themes added on this device; the theme ids name them as `custom:<id>`. */
  customThemes: Schema.Array(
    Schema.declare(
      (value): value is ThemeDefinition => typeof value === "object" && value !== null,
    ),
  ),
  toolCallVisibility: ToolCallVisibility,
  /** `null` follows the platform default (`system` on iOS, `dm-sans` on Android). */
  fontId: Schema.NullOr(MobileFontId),
  monoFontId: MobileMonoFontId,
  /** The composer's typeface; `null` follows `fontId`. */
  promptFontId: Schema.NullOr(MobilePromptFontId),
  /** `null` follows `monoFontId`. */
  terminalFontId: Schema.NullOr(MobileMonoFontId),
  /** Percent, like the web client's `appearanceContrast`. */
  appearanceContrast: Schema.Number,
  effortDisplay: EffortDisplay,
  /** Whether the build's version pill shows beside the wordmark. */
  stageBadgeEnabled: Schema.Boolean,
  /** Keeps the branch control above the composer after a thread starts. */
  persistComposerContext: Schema.Boolean,
  baseFontSize: Schema.Number,
  /** `null` derives from `baseFontSize`. */
  codeFontSize: Schema.NullOr(Schema.Number),
  codeWordBreak: Schema.Boolean,
  diffIgnoreWhitespace: Schema.Boolean,
  diffFilesCollapsed: Schema.Boolean,
  diffColorScheme: DiffColorScheme,
  /** `null` derives from `baseFontSize`. */
  terminalFontSize: Schema.NullOr(Schema.Number),
  followUpBehavior: FollowUpBehavior,
  reviewDefaultSection: ReviewDefaultSection,
  composerEnterBehavior: ComposerEnterBehavior,
  /** Whether the `/` menu also lists skills. */
  showSkillsInSlashMenu: Schema.Boolean,
  /** What VoiceOver and TalkBack hear from the open thread. */
  screenReaderAnnouncements: ScreenReaderAnnouncements,
  /** Hardware keyboard shortcuts changed on this device, by command. */
  hardwareShortcuts: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  projectGroupingMode: SidebarProjectGroupingMode,
  /** Rules of single checkouts, by `derivePhysicalProjectKey`. */
  projectGroupingOverrides: Schema.Record(Schema.String, SidebarProjectGroupingMode),
  /** A new thread starts on the project's least busy machine. */
  loadBalancingEnabled: Schema.Boolean,
  /** How much a machine is preferred, by environment id; 0 leaves it to manual picks. */
  loadBalancingWeights: LoadBalancingWeights,
  threadListFilters: ThreadListFilters,
  /** Recent Chats searches, newest first, as apps/mobile saves them. */
  threadSearchHistory: Schema.Array(Schema.String),
  pullRequestListFilters: PullRequestListPreferences,
  pullRequestMergeMethod: Schema.NullOr(PullRequestMergeMethod),
  pullRequestNewestFirst: Schema.Boolean,
  pullRequestSavedViews: Schema.Array(PullRequestSavedView),
  issueSavedViews: Schema.Array(IssueSavedView),
  sidebarThreadGroupTint: Schema.Boolean,
  workingShelfEnabled: Schema.Boolean,
  boringSidebarEnabled: Schema.Boolean,
  /** Set once the Labs page's experimental-features notice is dismissed. */
  labsWarningAccepted: Schema.Boolean,
  useLastProjectForNewThreads: Schema.Boolean,
  lastThreadProject: Schema.NullOr(ThreadProjectRef),
  navigationTabOrder: Schema.Array(NavigationTabSchema),
  hiddenNavigationTabs: Schema.Array(NavigationTabSchema),
  threadSwipes: ThreadSwipePreferences,
  threadRowLayout: ThreadRowLayoutSchema,
  /** When `threadRowLayout` last changed here or by an agent; only newer agent sets apply. */
  threadRowLayoutSetAt: Schema.String,
  connectionTracesEnabled: Schema.Boolean,
  threadListWorkingShelfExpanded: Schema.Boolean,
  threadListCollapsedProjectFolders: Schema.Array(Schema.String),
  /** Thread groups collapsed or expanded away from how their section starts. */
  threadListToggledGroups: Schema.Array(Schema.String),
  threadListSnoozedShelfExpanded: Schema.Boolean,
  threadListSettledShelfExpanded: Schema.Boolean,
  /** Accounts that chose "Don't show this again" on the post-sign-in T3 Connect sheet. */
  connectOnboardingOptOutAccounts: Schema.Array(Schema.String),
  /** The chosen question kind filter on the Workflows Needs-you tab. */
  workflowQuestionKind: Schema.NullOr(Schema.String),
  /** Dismissed host pressure notices, per environment and pressure kind. */
  hostPressureDismissals: Schema.Array(HostPressureDismissal),
  /** The store release whose update notice was closed. */
  dismissedStoreUpdate: Schema.NullOr(Schema.String),
  reviewPrompt: Schema.NullOr(ReviewPromptHistory),
  /** Per-environment watermark of T3 Connect devices already noticed on this phone. */
  connectDevicesSeenThrough: Schema.Record(Schema.String, Schema.Number),
  /** apps/mobile's preferred microphone priority list. */
  microphones: Schema.Array(MicrophoneEntrySchema),
  dictationEnabled: Schema.Boolean,
  rawAudioEnabled: Schema.NullOr(Schema.Boolean),
  speech: SpeechPreferences,
  /** Whether iOS Live Activities / Android ongoing agent activity updates are enabled. */
  liveActivitiesEnabled: Schema.Boolean,
  /** Push only approvals, questions and failures; finished turns stay quiet. */
  notificationsOnlyWhenNeeded: Schema.Boolean,
  /** Notification banners also show while the app is open. */
  inAppNotificationsEnabled: Schema.Boolean,
  timestampFormat: TimestampFormat,
  projectSortOrder: HomeProjectSortOrder,
  confirmThreadUnpin: Schema.Boolean,
  confirmThreadArchive: Schema.Boolean,
  confirmThreadDelete: Schema.Boolean,
  confirmTerminalClose: Schema.Boolean,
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
  customThemes: [],
  toolCallVisibility: "showAll",
  fontId: null,
  monoFontId: "system",
  promptFontId: null,
  terminalFontId: null,
  appearanceContrast: 100,
  effortDisplay: "label",
  stageBadgeEnabled: true,
  persistComposerContext: false,
  baseFontSize: DEFAULT_BASE_FONT_SIZE,
  codeFontSize: null,
  codeWordBreak: false,
  diffIgnoreWhitespace: false,
  diffFilesCollapsed: false,
  diffColorScheme: "red-green",
  terminalFontSize: null,
  followUpBehavior: "steer",
  reviewDefaultSection: "branch-range",
  composerEnterBehavior: "send",
  showSkillsInSlashMenu: true,
  screenReaderAnnouncements: "status",
  hardwareShortcuts: {},
  projectGroupingMode: "repository",
  projectGroupingOverrides: {},
  loadBalancingEnabled: false,
  loadBalancingWeights: {},
  threadListFilters: { environmentId: null, projectKey: null },
  threadSearchHistory: [],
  pullRequestListFilters: { environmentId: null, controls: {} },
  pullRequestMergeMethod: null,
  pullRequestNewestFirst: true,
  pullRequestSavedViews: [],
  issueSavedViews: [],
  sidebarThreadGroupTint: false,
  workingShelfEnabled: true,
  boringSidebarEnabled: false,
  labsWarningAccepted: false,
  useLastProjectForNewThreads: true,
  lastThreadProject: null,
  navigationTabOrder: [],
  hiddenNavigationTabs: [],
  threadSwipes: DEFAULT_THREAD_SWIPES,
  threadRowLayout: {},
  threadRowLayoutSetAt: "",
  connectionTracesEnabled: true,
  threadListWorkingShelfExpanded: false,
  threadListCollapsedProjectFolders: [],
  threadListToggledGroups: [],
  threadListSnoozedShelfExpanded: false,
  threadListSettledShelfExpanded: false,
  connectOnboardingOptOutAccounts: [],
  workflowQuestionKind: null,
  hostPressureDismissals: [],
  dismissedStoreUpdate: null,
  reviewPrompt: null,
  connectDevicesSeenThrough: {},
  microphones: [],
  dictationEnabled: true,
  rawAudioEnabled: null,
  speech: DEFAULT_SPEECH_PREFERENCES,
  liveActivitiesEnabled: true,
  notificationsOnlyWhenNeeded: false,
  inAppNotificationsEnabled: true,
  timestampFormat: "locale",
  projectSortOrder: "updated_at",
  confirmThreadUnpin: false,
  confirmThreadArchive: false,
  confirmThreadDelete: true,
  confirmTerminalClose: true,
  streamingHapticsEnabled: false,
  resizeImageAttachments: true,
  openThreadsAtLastUserMessage: false,
  usageLimitsShowUsed: false,
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Preferences));

const schemaIsCache = new WeakMap<Schema.Top, (u: unknown) => boolean>();
const cachedSchemaIs = <A>(schema: Schema.Schema<A>): ((u: unknown) => u is A) => {
  let guard = schemaIsCache.get(schema);
  if (guard === undefined) {
    guard = Schema.is(schema);
    schemaIsCache.set(schema, guard);
  }
  return guard as (u: unknown) => u is A;
};

const boolOr = (value: unknown, fallback: boolean): boolean =>
  typeof value === "boolean" ? value : fallback;

const stringOr = (value: unknown, fallback: string): string =>
  typeof value === "string" ? value : fallback;

const nullableFieldOr = <A>(
  schema: Schema.Schema<A>,
  value: unknown,
  fallback: A | null,
): A | null =>
  value === null
    ? null
    : value === undefined
      ? fallback
      : cachedSchemaIs(schema)(value)
        ? value
        : fallback;

const stringArrayOr = (value: unknown, fallback: ReadonlyArray<string>): ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? value : fallback;

const fieldOr = <A>(schema: Schema.Schema<A>, value: unknown, fallback: A): A =>
  value === undefined ? fallback : cachedSchemaIs(schema)(value) ? value : fallback;

function decodeNavigationTabs(value: unknown): ReadonlyArray<NavigationTab> {
  if (!Array.isArray(value) || value.length === 0) return [];
  return value.filter(cachedSchemaIs(NavigationTabSchema));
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
    language: stringOr(record.language, DEFAULT_PREFERENCES.language),
    theme: fieldOr(ThemePreference, record.theme, DEFAULT_PREFERENCES.theme),
    lightThemeId: fieldOr(ThemeId, record.lightThemeId, DEFAULT_PREFERENCES.lightThemeId),
    darkThemeId: fieldOr(ThemeId, record.darkThemeId, DEFAULT_PREFERENCES.darkThemeId),
    customThemes: readSavedMobileThemes(record.customThemes),
    toolCallVisibility: fieldOr(
      ToolCallVisibility,
      record.toolCallVisibility,
      DEFAULT_PREFERENCES.toolCallVisibility,
    ),
    fontId: nullableFieldOr(MobileFontId, record.fontId, DEFAULT_PREFERENCES.fontId),
    monoFontId: fieldOr(MobileMonoFontId, record.monoFontId, DEFAULT_PREFERENCES.monoFontId),
    promptFontId: nullableFieldOr(
      MobilePromptFontId,
      record.promptFontId,
      DEFAULT_PREFERENCES.promptFontId,
    ),
    terminalFontId: nullableFieldOr(
      MobileMonoFontId,
      record.terminalFontId,
      DEFAULT_PREFERENCES.terminalFontId,
    ),
    appearanceContrast: normalizeThemeContrast(record.appearanceContrast),
    effortDisplay: fieldOr(EffortDisplay, record.effortDisplay, DEFAULT_PREFERENCES.effortDisplay),
    stageBadgeEnabled: boolOr(record.stageBadgeEnabled, DEFAULT_PREFERENCES.stageBadgeEnabled),
    persistComposerContext: boolOr(
      record.persistComposerContext,
      DEFAULT_PREFERENCES.persistComposerContext,
    ),
    baseFontSize: normalizeBaseFontSize(
      typeof record.baseFontSize === "number" ? record.baseFontSize : undefined,
    ),
    codeFontSize,
    codeWordBreak: boolOr(record.codeWordBreak, DEFAULT_PREFERENCES.codeWordBreak),
    diffIgnoreWhitespace: boolOr(
      record.diffIgnoreWhitespace,
      DEFAULT_PREFERENCES.diffIgnoreWhitespace,
    ),
    diffFilesCollapsed: boolOr(record.diffFilesCollapsed, DEFAULT_PREFERENCES.diffFilesCollapsed),
    diffColorScheme: fieldOr(
      DiffColorScheme,
      record.diffColorScheme,
      DEFAULT_PREFERENCES.diffColorScheme,
    ),
    terminalFontSize,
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
    showSkillsInSlashMenu: boolOr(
      record.showSkillsInSlashMenu,
      DEFAULT_PREFERENCES.showSkillsInSlashMenu,
    ),
    screenReaderAnnouncements: fieldOr(
      ScreenReaderAnnouncements,
      record.screenReaderAnnouncements,
      DEFAULT_PREFERENCES.screenReaderAnnouncements,
    ),
    hardwareShortcuts: readHardwareShortcutOverrides(record.hardwareShortcuts),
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
    projectGroupingOverrides: fieldOr(
      Schema.Record(Schema.String, SidebarProjectGroupingMode),
      record.projectGroupingOverrides,
      DEFAULT_PREFERENCES.projectGroupingOverrides,
    ),
    loadBalancingEnabled: fieldOr(
      Schema.Boolean,
      record.loadBalancingEnabled,
      DEFAULT_PREFERENCES.loadBalancingEnabled,
    ),
    loadBalancingWeights: fieldOr(
      LoadBalancingWeights,
      record.loadBalancingWeights,
      DEFAULT_PREFERENCES.loadBalancingWeights,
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
    pullRequestMergeMethod: nullableFieldOr(
      PullRequestMergeMethod,
      record.pullRequestMergeMethod,
      DEFAULT_PREFERENCES.pullRequestMergeMethod,
    ),
    pullRequestNewestFirst: boolOr(
      record.pullRequestNewestFirst,
      DEFAULT_PREFERENCES.pullRequestNewestFirst,
    ),
    // One unreadable view drops only itself, as apps/mobile's decoder does.
    pullRequestSavedViews:
      Array.isArray(record.pullRequestSavedViews) && record.pullRequestSavedViews.length > 0
        ? record.pullRequestSavedViews.filter(cachedSchemaIs(PullRequestSavedView))
        : DEFAULT_PREFERENCES.pullRequestSavedViews,
    issueSavedViews:
      Array.isArray(record.issueSavedViews) && record.issueSavedViews.length > 0
        ? record.issueSavedViews.filter(cachedSchemaIs(IssueSavedView))
        : DEFAULT_PREFERENCES.issueSavedViews,
    sidebarThreadGroupTint: boolOr(
      record.sidebarThreadGroupTint,
      DEFAULT_PREFERENCES.sidebarThreadGroupTint,
    ),
    workingShelfEnabled: boolOr(
      record.workingShelfEnabled,
      DEFAULT_PREFERENCES.workingShelfEnabled,
    ),
    boringSidebarEnabled: boolOr(
      record.boringSidebarEnabled,
      DEFAULT_PREFERENCES.boringSidebarEnabled,
    ),
    labsWarningAccepted: boolOr(
      record.labsWarningAccepted,
      DEFAULT_PREFERENCES.labsWarningAccepted,
    ),
    useLastProjectForNewThreads: boolOr(
      record.useLastProjectForNewThreads,
      DEFAULT_PREFERENCES.useLastProjectForNewThreads,
    ),
    lastThreadProject: nullableFieldOr(
      ThreadProjectRef,
      record.lastThreadProject,
      DEFAULT_PREFERENCES.lastThreadProject,
    ),
    navigationTabOrder: decodeNavigationTabs(record.navigationTabOrder),
    hiddenNavigationTabs: decodeNavigationTabs(record.hiddenNavigationTabs),
    threadSwipes: fieldOr(ThreadSwipePreferences, record.threadSwipes, DEFAULT_THREAD_SWIPES),
    threadRowLayout: decodeThreadRowLayout(record.threadRowLayout),
    threadRowLayoutSetAt: stringOr(
      record.threadRowLayoutSetAt,
      DEFAULT_PREFERENCES.threadRowLayoutSetAt,
    ),
    connectionTracesEnabled: boolOr(
      record.connectionTracesEnabled,
      DEFAULT_PREFERENCES.connectionTracesEnabled,
    ),
    threadListWorkingShelfExpanded: boolOr(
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
    threadListSnoozedShelfExpanded: boolOr(
      record.threadListSnoozedShelfExpanded,
      DEFAULT_PREFERENCES.threadListSnoozedShelfExpanded,
    ),
    threadListSettledShelfExpanded: boolOr(
      record.threadListSettledShelfExpanded,
      DEFAULT_PREFERENCES.threadListSettledShelfExpanded,
    ),
    connectOnboardingOptOutAccounts: stringArrayOr(
      record.connectOnboardingOptOutAccounts,
      DEFAULT_PREFERENCES.connectOnboardingOptOutAccounts,
    ),
    workflowQuestionKind:
      record.workflowQuestionKind === null || typeof record.workflowQuestionKind === "string"
        ? record.workflowQuestionKind
        : DEFAULT_PREFERENCES.workflowQuestionKind,
    hostPressureDismissals:
      Array.isArray(record.hostPressureDismissals) && record.hostPressureDismissals.length > 0
        ? record.hostPressureDismissals.filter(cachedSchemaIs(HostPressureDismissal))
        : DEFAULT_PREFERENCES.hostPressureDismissals,
    dismissedStoreUpdate: nullableFieldOr(
      Schema.String,
      record.dismissedStoreUpdate,
      DEFAULT_PREFERENCES.dismissedStoreUpdate,
    ),
    reviewPrompt: nullableFieldOr(
      ReviewPromptHistory,
      record.reviewPrompt,
      DEFAULT_PREFERENCES.reviewPrompt,
    ),
    connectDevicesSeenThrough:
      typeof record.connectDevicesSeenThrough === "object" &&
      record.connectDevicesSeenThrough !== null &&
      !Array.isArray(record.connectDevicesSeenThrough) &&
      Object.values(record.connectDevicesSeenThrough).every((v) => typeof v === "number")
        ? (record.connectDevicesSeenThrough as Record<string, number>)
        : DEFAULT_PREFERENCES.connectDevicesSeenThrough,
    microphones:
      Array.isArray(record.microphones) && record.microphones.length > 0
        ? record.microphones.filter(cachedSchemaIs(MicrophoneEntrySchema))
        : DEFAULT_PREFERENCES.microphones,
    dictationEnabled: boolOr(record.dictationEnabled, DEFAULT_PREFERENCES.dictationEnabled),
    rawAudioEnabled:
      record.rawAudioEnabled === null || typeof record.rawAudioEnabled === "boolean"
        ? record.rawAudioEnabled
        : null,
    speech: readSpeechPreferences(record.speech),
    liveActivitiesEnabled: boolOr(
      record.liveActivitiesEnabled,
      DEFAULT_PREFERENCES.liveActivitiesEnabled,
    ),
    notificationsOnlyWhenNeeded: boolOr(
      record.notificationsOnlyWhenNeeded,
      DEFAULT_PREFERENCES.notificationsOnlyWhenNeeded,
    ),
    inAppNotificationsEnabled: boolOr(
      record.inAppNotificationsEnabled,
      DEFAULT_PREFERENCES.inAppNotificationsEnabled,
    ),
    confirmThreadUnpin: boolOr(record.confirmThreadUnpin, DEFAULT_PREFERENCES.confirmThreadUnpin),
    confirmThreadArchive: boolOr(
      record.confirmThreadArchive,
      DEFAULT_PREFERENCES.confirmThreadArchive,
    ),
    confirmThreadDelete: boolOr(
      record.confirmThreadDelete,
      DEFAULT_PREFERENCES.confirmThreadDelete,
    ),
    confirmTerminalClose: boolOr(
      record.confirmTerminalClose,
      DEFAULT_PREFERENCES.confirmTerminalClose,
    ),
    timestampFormat: fieldOr(
      TimestampFormat,
      record.timestampFormat,
      DEFAULT_PREFERENCES.timestampFormat,
    ),
    projectSortOrder: fieldOr(
      HomeProjectSortOrder,
      record.projectSortOrder,
      DEFAULT_PREFERENCES.projectSortOrder,
    ),
    streamingHapticsEnabled: boolOr(
      record.streamingHapticsEnabled,
      DEFAULT_PREFERENCES.streamingHapticsEnabled,
    ),
    resizeImageAttachments: boolOr(
      record.resizeImageAttachments,
      DEFAULT_PREFERENCES.resizeImageAttachments,
    ),
    openThreadsAtLastUserMessage: boolOr(
      record.openThreadsAtLastUserMessage,
      DEFAULT_PREFERENCES.openThreadsAtLastUserMessage,
    ),
    usageLimitsShowUsed: boolOr(
      record.usageLimitsShowUsed,
      DEFAULT_PREFERENCES.usageLimitsShowUsed,
    ),
  };
}

export const encodePreferences = (preferences: Preferences): string => encodeJson(preferences);
