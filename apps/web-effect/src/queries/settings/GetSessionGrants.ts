import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Query from "effect/ui/Query";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { SessionGrantsResult } from "../../components/settings/connections/connectionsData.ts";
import * as Environments from "../../services/Environments.ts";

/**
 * The scopes this client's session grants on an environment (`null` is the primary), as apps/web's
 * useEnvironmentSessionState: pending until the environment connects, so a page that mounts while
 * it connects still gets an answer. A refused or failed read grants nothing and says it failed.
 */
export class GetSessionGrants extends Query.Service<GetSessionGrants>()(
  "settings/GetSessionGrants",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: SessionGrantsResult,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        Effect.flatMap(
          environmentId === null ? environments.rootId : Effect.succeed(environmentId),
          (id) =>
            environments.entries.pipe(
              Stream.filter((entries) =>
                entries.some((entry) => entry.environmentId === id && entry.phase === "connected"),
              ),
              Stream.runHead,
              Effect.andThen(environments.sessionGrants(id)),
            ),
        ).pipe(
          Effect.map((grants) => ({ ...grants, failed: false })),
          Effect.orElseSucceed(() => ({ authenticated: false, scopes: [], failed: true })),
        );
    }),
  );
}

/** Whether a read of the grants has answered and includes `scope`. */
export const grantsScope = (grants: SessionGrantsResult | null, scope: string) =>
  grants !== null && grants.authenticated && grants.scopes.includes(scope);
