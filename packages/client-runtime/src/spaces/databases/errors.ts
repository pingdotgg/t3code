import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

function field(failure: unknown, key: string): unknown {
  return typeof failure === "object" && failure !== null ? Reflect.get(failure, key) : undefined;
}

const DATABASE_REASONS: Record<string, string> = {
  duplicate_name: msg("That name is already used."),
  last_option: msg("A property needs at least one option."),
  last_view: msg("A database needs at least one view."),
  last_data_source: msg("A database needs at least one data source."),
  invalid_view: msg("That view change isn't valid."),
  not_a_row: msg("That page isn't a row of this database."),
  invalid_time_zone: msg("Your time zone isn't supported by this server."),
};

const LIMITS: Record<string, string> = {
  maxRowsPerDataSource: msg("This database has reached its row limit."),
  maxPropertiesPerDataSource: msg("This database has reached its property limit."),
  maxViewsPerDatabase: msg("This database has reached its view limit."),
  maxOptionsPerProperty: msg("This property has reached its option limit."),
};

/** The server's explanation of a refused formula, rollup or dependency cycle. */
export function databaseErrorDetail(failure: unknown): string | undefined {
  if (field(failure, "_tag") !== "SpaceDatabaseError") return undefined;
  const detail = field(failure, "detail");
  return typeof detail === "string" && detail !== "" ? detail : undefined;
}

/** Plain copy for a failed database request. */
export function databaseErrorMessage(failure: unknown, resolve: M = mFallback): string {
  const tag = field(failure, "_tag");
  if (tag === "SpaceDatabaseError") {
    const reason = field(failure, "reason");
    const detail = databaseErrorDetail(failure);
    if (detail !== undefined && (reason === "invalid_property_config" || reason === "cycle"))
      return detail;
    if (reason === "cycle") return resolve(msg("These properties depend on each other in a loop."));
    if (typeof reason === "string" && DATABASE_REASONS[reason])
      return resolve(DATABASE_REASONS[reason]);
    return resolve(msg("The database request couldn't be completed."));
  }
  if (tag === "SpaceLimitExceededError") {
    const limit = field(failure, "limit");
    return (
      (typeof limit === "string" && LIMITS[limit] && resolve(LIMITS[limit])) ||
      resolve(msg("That is over a limit of this database."))
    );
  }
  if (tag === "SpaceValidationError") {
    if (field(failure, "reason") === "trashed") return resolve(msg("This item is in the trash."));
    return resolve(msg("That value isn't valid."));
  }
  if (tag === "SpacesUnavailableError")
    return resolve(msg("Databases aren't available on this server."));
  if (failure instanceof Error && failure.message) return failure.message;
  return resolve(msg("Something went wrong. Try again."));
}
