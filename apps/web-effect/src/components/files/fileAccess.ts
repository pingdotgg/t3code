import { AuthFilesystemWriteScope, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import * as Environments from "../../services/Environments.ts";

/** apps/web's `AuthFilesystemWriteScope` check: whether this session may write workspace files. */
export class GetFileWriteAccess extends Query.Service<GetFileWriteAccess>()(
  "files/GetFileWriteAccess",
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
              (grants) => grants.authenticated && grants.scopes.includes(AuthFilesystemWriteScope),
            ),
          );
    }),
  );
}
