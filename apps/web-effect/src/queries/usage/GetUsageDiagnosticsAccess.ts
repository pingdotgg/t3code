import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as Environments from "../../services/Environments.ts";

/** client-runtime's resolveUsageAccess: whether this session may read an environment's usage. */
export class GetUsageDiagnosticsAccess extends Query.Service<GetUsageDiagnosticsAccess>()(
  "usage/GetUsageDiagnosticsAccess",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Boolean,
    error: Environments.SessionGrantsError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments
          .sessionGrants(environmentId)
          .pipe(
            Effect.map(
              (grants) => grants.authenticated && grants.scopes.includes(AuthDiagnosticsReadScope),
            ),
          );
    }),
  );
}
