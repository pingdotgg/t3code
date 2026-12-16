import * as Effect from "effect/Effect";

import * as PublicAccess from "../publicAccess/PublicAccess.ts";

/**
 * The one public base URL, `PublicAccess.effectiveUrl`. Read it when a layer builds so no
 * per-request effect carries the service requirement.
 */
export const makePublicBaseUrl = Effect.gen(function* () {
  const access = yield* PublicAccess.PublicAccess;
  return access.resolveUrl;
});
