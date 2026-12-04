import type * as SpacetimeReact from "spacetimedb/react";

/**
 * The SDK's React hooks, typed against the SDK copy these bindings compile with.
 * A client whose React differs from web's gets its own copy of the SDK from pnpm.
 * It imports the hooks from that copy, so they share its React, and casts them to
 * this type so the bindings' tables, reducers, and builder line up.
 */
export type SpacetimeReactApi = typeof SpacetimeReact;
