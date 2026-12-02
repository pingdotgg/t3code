import { HostPressureDismissal } from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  PullRequestListControls,
  PullRequestSavedView,
} from "@t3tools/client-runtime/pull-request-list";
import { SavedViewIdentity } from "@t3tools/client-runtime/saved-views";
import {
  EnvironmentId,
  IssueInvolvement,
  IssueListSort,
  IssueListState,
  PullRequestMergeMethod,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MOBILE_THEME_IDS, type MobileThemeId } from "@t3tools/shared/mobileTheme";

// apps/mobile's lib/terminalPreferences.ts.
export const DEFAULT_TERMINAL_FONT_SIZE = 10.5;
export const TERMINAL_FONT_SIZE_STEP = 0.5;
export const MIN_TERMINAL_FONT_SIZE = 6;
export const MAX_TERMINAL_FONT_SIZE = 14;

export function normalizeTerminalFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_FONT_SIZE;
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, value));
}

export const ThemePreference = Schema.Literals(["auto", "light", "dark"]);
export type ThemePreference = typeof ThemePreference.Type;

/** apps/mobile's color themes; Material You is Android-only. */
export const ThemeId = Schema.Literals(MOBILE_THEME_IDS.filter((id) => id !== "material-you"));
export type ThemeId = Exclude<MobileThemeId, "material-you">;

export const FollowUpBehavior = Schema.Literals(["queue", "steer"]);
export type FollowUpBehavior = typeof FollowUpBehavior.Type;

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
});
export type IssueSavedView = typeof IssueSavedView.Type;

/** The Chats list's environment and project filters, as apps/mobile saves them. */
const ThreadListFilters = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  projectKey: Schema.NullOr(Schema.String),
});

const Preferences = Schema.Struct({
  /** The client `language` setting: a locale code or "system", as apps/mobile saves it. */
  language: Schema.String,
  theme: ThemePreference,
  lightThemeId: ThemeId,
  darkThemeId: ThemeId,
  followUpBehavior: FollowUpBehavior,
  composerEnterBehavior: ComposerEnterBehavior,
  projectGroupingMode: SidebarProjectGroupingMode,
  threadListFilters: ThreadListFilters,
  pullRequestListFilters: PullRequestListPreferences,
  pullRequestMergeMethod: Schema.NullOr(PullRequestMergeMethod),
  pullRequestSavedViews: Schema.Array(PullRequestSavedView),
  issueSavedViews: Schema.Array(IssueSavedView),
  workingShelfEnabled: Schema.Boolean,
  threadListWorkingShelfExpanded: Schema.Boolean,
  threadListSnoozedShelfExpanded: Schema.Boolean,
  threadListSettledShelfExpanded: Schema.Boolean,
  /** Accounts that chose "Don't show this again" on the post-sign-in T3 Connect sheet. */
  connectOnboardingOptOutAccounts: Schema.Array(Schema.String),
  /** apps/mobile's terminal text size, in points. */
  terminalFontSize: Schema.Number,
  /** The chosen question kind filter on the Workflows Needs-you tab. */
  workflowQuestionKind: Schema.NullOr(Schema.String),
  /** Dismissed host pressure notices, per environment and pressure kind. */
  hostPressureDismissals: Schema.Array(HostPressureDismissal),
  /** Per-environment watermark of T3 Connect devices already noticed on this phone. */
  connectDevicesSeenThrough: Schema.Record(Schema.String, Schema.Number),
  /** apps/mobile's preferred microphone priority list. */
  microphones: Schema.Array(MicrophoneEntrySchema),
});
export type Preferences = typeof Preferences.Type;

/** The RN app's defaults, so both clients start out alike. */
export const DEFAULT_PREFERENCES: Preferences = {
  language: "en",
  theme: "auto",
  lightThemeId: "t3-code",
  darkThemeId: "t3-code",
  followUpBehavior: "steer",
  composerEnterBehavior: "send",
  projectGroupingMode: "repository",
  threadListFilters: { environmentId: null, projectKey: null },
  pullRequestListFilters: { environmentId: null, controls: {} },
  pullRequestMergeMethod: null,
  pullRequestSavedViews: [],
  issueSavedViews: [],
  workingShelfEnabled: true,
  threadListWorkingShelfExpanded: false,
  threadListSnoozedShelfExpanded: false,
  threadListSettledShelfExpanded: false,
  connectOnboardingOptOutAccounts: [],
  terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
  workflowQuestionKind: null,
  hostPressureDismissals: [],
  connectDevicesSeenThrough: {},
  microphones: [],
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Preferences));

const fieldOr = <A>(schema: Schema.Schema<A>, value: unknown, fallback: A): A =>
  Schema.is(schema)(value) ? value : fallback;

/** Reads a saved preferences file, keeping each valid field and defaulting the rest. */
export function decodePreferences(raw: string | undefined): Preferences {
  const parsed = raw === undefined ? Option.none() : decodeJson(raw);
  const record =
    Option.isSome(parsed) && typeof parsed.value === "object" && parsed.value !== null
      ? (parsed.value as Record<string, unknown>)
      : {};
  return {
    language: fieldOr(Schema.String, record.language, DEFAULT_PREFERENCES.language),
    theme: fieldOr(ThemePreference, record.theme, DEFAULT_PREFERENCES.theme),
    lightThemeId: fieldOr(ThemeId, record.lightThemeId, DEFAULT_PREFERENCES.lightThemeId),
    darkThemeId: fieldOr(ThemeId, record.darkThemeId, DEFAULT_PREFERENCES.darkThemeId),
    followUpBehavior: fieldOr(
      FollowUpBehavior,
      record.followUpBehavior,
      DEFAULT_PREFERENCES.followUpBehavior,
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
    workingShelfEnabled: fieldOr(
      Schema.Boolean,
      record.workingShelfEnabled,
      DEFAULT_PREFERENCES.workingShelfEnabled,
    ),
    threadListWorkingShelfExpanded: fieldOr(
      Schema.Boolean,
      record.threadListWorkingShelfExpanded,
      DEFAULT_PREFERENCES.threadListWorkingShelfExpanded,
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
    connectOnboardingOptOutAccounts: fieldOr(
      Schema.Array(Schema.String),
      record.connectOnboardingOptOutAccounts,
      DEFAULT_PREFERENCES.connectOnboardingOptOutAccounts,
    ),
    terminalFontSize: normalizeTerminalFontSize(
      fieldOr(Schema.Number, record.terminalFontSize, DEFAULT_PREFERENCES.terminalFontSize),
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
  };
}

export const encodePreferences = (preferences: Preferences): string => encodeJson(preferences);
