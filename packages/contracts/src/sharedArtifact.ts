import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * What someone without an account gets from an artifact's share link. The page and two calls named
 * in `sharedArtifactPaths` are all a link opens: it is not a session, and nothing else accepts it.
 */

/** Both calls are a POST with this body, so the credential stays out of addresses and logs. */
export const SharedArtifactRequest = Schema.Struct({
  credential: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type SharedArtifactRequest = typeof SharedArtifactRequest.Type;

export const SharedArtifact = Schema.Struct({
  title: TrimmedNonEmptyString,
  fileName: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
  expiresAt: IsoDateTime,
});
export type SharedArtifact = typeof SharedArtifact.Type;
