import * as Config from "effect/Config";
import * as Option from "effect/Option";

declare const __T3CODE_BUILD_SPACETIME_URL__: string | undefined;
declare const __T3CODE_BUILD_SPACETIME_DATABASE__: string | undefined;

// Release bundles bake the production module's URL and database in, as clients
// do; the environment variables win.
const buildTimeSpacetimeUrl =
  typeof __T3CODE_BUILD_SPACETIME_URL__ === "undefined"
    ? ""
    : __T3CODE_BUILD_SPACETIME_URL__.trim();
const buildTimeSpacetimeDatabase =
  typeof __T3CODE_BUILD_SPACETIME_DATABASE__ === "undefined"
    ? ""
    : __T3CODE_BUILD_SPACETIME_DATABASE__.trim();

/** The Live agents (Spacetime) server. */
export const spacetimeUrlConfig = Config.String("T3CODE_SPACETIME_URL").pipe(
  Config.option,
  Config.map((url) =>
    Option.isNone(url) && buildTimeSpacetimeUrl ? Option.some(buildTimeSpacetimeUrl) : url,
  ),
);

export const spacetimeDatabaseConfig = Config.String("T3CODE_SPACETIME_DATABASE").pipe(
  Config.withDefault(buildTimeSpacetimeDatabase || "t3-relay"),
);

/** The T3 Connect account (Clerk subject) linked to this environment, kept by
    SpacetimeRelay so telemetry can name it at startup, before any connection. */
export const LINKED_ACCOUNT_SECRET = "spacetime-linked-account";
