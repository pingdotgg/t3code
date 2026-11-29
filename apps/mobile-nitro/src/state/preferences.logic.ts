import {
  PullRequestListControls,
  PullRequestSavedView,
} from "@t3tools/client-runtime/pull-request-list";
import { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MOBILE_THEME_IDS, type MobileThemeId } from "@t3tools/shared/mobileTheme";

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

/** The PR list's environment and, per environment scope (`""` for all), its filters, as in apps/mobile. */
const PullRequestListPreferences = Schema.Struct({
  environmentId: Schema.NullOr(Schema.String),
  controls: Schema.Record(Schema.String, PullRequestListControls),
});

/** The Chats list's environment and project filters, as apps/mobile saves them. */
const ThreadListFilters = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  projectKey: Schema.NullOr(Schema.String),
});

const Preferences = Schema.Struct({
  theme: ThemePreference,
  lightThemeId: ThemeId,
  darkThemeId: ThemeId,
  followUpBehavior: FollowUpBehavior,
  composerEnterBehavior: ComposerEnterBehavior,
  projectGroupingMode: SidebarProjectGroupingMode,
  threadListFilters: ThreadListFilters,
  pullRequestListFilters: PullRequestListPreferences,
  pullRequestSavedViews: Schema.Array(PullRequestSavedView),
  workingShelfEnabled: Schema.Boolean,
  threadListWorkingShelfExpanded: Schema.Boolean,
  threadListSnoozedShelfExpanded: Schema.Boolean,
  threadListSettledShelfExpanded: Schema.Boolean,
});
export type Preferences = typeof Preferences.Type;

/** The RN app's defaults, so both clients start out alike. */
export const DEFAULT_PREFERENCES: Preferences = {
  theme: "auto",
  lightThemeId: "t3-code",
  darkThemeId: "t3-code",
  followUpBehavior: "steer",
  composerEnterBehavior: "send",
  projectGroupingMode: "repository",
  threadListFilters: { environmentId: null, projectKey: null },
  pullRequestListFilters: { environmentId: null, controls: {} },
  pullRequestSavedViews: [],
  workingShelfEnabled: true,
  threadListWorkingShelfExpanded: false,
  threadListSnoozedShelfExpanded: false,
  threadListSettledShelfExpanded: false,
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
    // One unreadable view drops only itself, as apps/mobile's decoder does.
    pullRequestSavedViews: Array.isArray(record.pullRequestSavedViews)
      ? record.pullRequestSavedViews.filter(Schema.is(PullRequestSavedView))
      : DEFAULT_PREFERENCES.pullRequestSavedViews,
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
  };
}

export const encodePreferences = (preferences: Preferences): string => encodeJson(preferences);
