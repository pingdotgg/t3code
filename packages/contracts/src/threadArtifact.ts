import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A Claude artifact a thread published. A republish keeps `url` and moves `updatedAt`. */
export const ThreadArtifact = Schema.Struct({
  url: TrimmedNonEmptyString,
  artifactId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  publishedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ThreadArtifact = typeof ThreadArtifact.Type;
