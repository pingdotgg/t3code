import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { SidebarApi, SidebarError, ThreadSearchResults } from "../services/SidebarApi.ts";
import { environmentRouter } from "./environment.ts";

/** apps/web's THREAD_SEARCH_DEBOUNCE_MS: how long typing pauses before one machine is asked. */
export const THREAD_SEARCH_DEBOUNCE = "120 millis";
/** apps/web's THREAD_SEARCH_MULTI_ENV_DEBOUNCE_MS: several machines wait longer, sparing them. */
export const THREAD_SEARCH_MULTI_ENV_DEBOUNCE = "180 millis";

/**
 * Threads on one environment whose messages match `query`, plus the older settled threads the
 * shell left out that match. Short or wordless queries answer empty without asking the server.
 * Declare it with a `debounce` so typing doesn't send a request per keystroke: the constants
 * below, by how many machines are asked.
 */
export class SearchThreadMessages extends Query.Service<SearchThreadMessages>()(
  "sidebar/SearchThreadMessages",
  {
    args: {
      environmentId: EnvironmentId,
      query: Schema.String,
      /** The shell's older-settled cut; set, the server also ranks the threads below it. */
      olderSettledBefore: Schema.optional(Schema.String),
      projectIds: Schema.optional(Schema.Array(ProjectId)),
      /** The client's name for the machine, which the server's older settled ranking matches. */
      environmentLabel: Schema.optional(Schema.String),
      /** Older settled titles only, without message matches. */
      titlesOnly: Schema.optional(Schema.Boolean),
    },
    success: ThreadSearchResults,
    error: SidebarError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SidebarApi>();
      return ({
        environmentId,
        query,
        olderSettledBefore,
        projectIds,
        environmentLabel,
        titlesOnly,
      }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SidebarApi, (api) =>
            api.searchThreadMessages(query, {
              olderSettledBefore,
              projectIds,
              environmentLabel,
              titlesOnly,
            }),
          ),
        );
    }),
  );
}
