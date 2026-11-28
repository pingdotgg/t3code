import { SidebarProjectGroupingMode } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const ThemePreference = Schema.Literals(["auto", "light", "dark"]);
export type ThemePreference = typeof ThemePreference.Type;

export const FollowUpBehavior = Schema.Literals(["queue", "steer"]);
export type FollowUpBehavior = typeof FollowUpBehavior.Type;

const Preferences = Schema.Struct({
  theme: ThemePreference,
  followUpBehavior: FollowUpBehavior,
  projectGroupingMode: SidebarProjectGroupingMode,
});
export type Preferences = typeof Preferences.Type;

/** The RN app's defaults, so both clients start out alike. */
export const DEFAULT_PREFERENCES: Preferences = {
  theme: "auto",
  followUpBehavior: "steer",
  projectGroupingMode: "repository",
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
    followUpBehavior: fieldOr(
      FollowUpBehavior,
      record.followUpBehavior,
      DEFAULT_PREFERENCES.followUpBehavior,
    ),
    projectGroupingMode: fieldOr(
      SidebarProjectGroupingMode,
      record.projectGroupingMode,
      DEFAULT_PREFERENCES.projectGroupingMode,
    ),
  };
}

export const encodePreferences = (preferences: Preferences): string => encodeJson(preferences);
