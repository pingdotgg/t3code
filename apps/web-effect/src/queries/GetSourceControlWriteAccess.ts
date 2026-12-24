import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as Environments from "../services/Environments.ts";

/**
 * The environments this client's session may clone and push on (apps/web's
 * `useEnvironmentsWithScope(…, AuthSourceControlWriteScope)`); a refused read denies.
 */
export class GetSourceControlWriteAccess extends Query.Service<GetSourceControlWriteAccess>()(
  "newThread/GetSourceControlWriteAccess",
  {
    args: { environmentIds: Schema.Array(EnvironmentId) },
    success: Schema.Array(EnvironmentId),
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentIds }) =>
        Effect.forEach(
          environmentIds,
          (environmentId) =>
            environments.sessionGrants(environmentId).pipe(
              Effect.map(
                (grants) =>
                  grants.authenticated && grants.scopes.includes(AuthSourceControlWriteScope),
              ),
              Effect.orElseSucceed(() => false),
              Effect.map((granted) => (granted ? [environmentId] : [])),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.map((granted) => granted.flat()));
    }),
  );
}
