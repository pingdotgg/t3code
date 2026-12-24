import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ProjectFavicons } from "../services/ProjectFavicons.ts";

/** A project folder's icon URL, null for the monogram; the shared favicon service reads it once. */
export class LiveProjectFavicon extends Query.StreamService<LiveProjectFavicon>()(
  "projects/LiveProjectFavicon",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      faviconPath: Schema.NullOr(Schema.String),
    },
    success: Schema.NullOr(Schema.String),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const favicons = yield* ProjectFavicons;
      return (target) =>
        favicons
          .stream([{ id: target.cwd, ...target }])
          // A folder with nothing to report draws its monogram rather than failing the reader.
          .pipe(
            Stream.map((found) => found[target.cwd] ?? null),
            Stream.orElseIfEmpty(() => Stream.succeed(null)),
          );
    }),
  );
}
