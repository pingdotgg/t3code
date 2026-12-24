import * as Command from "effect/ui/Command";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Environments from "../../services/Environments.ts";

/**
 * apps/web's settings-write permission (`permissionAtom`): whether this connection may change the
 * environment's settings, as the host answers. No answer leaves controls usable; the server
 * stays authoritative.
 */
export class LoadSettingsWriteGrant extends Command.Service<LoadSettingsWriteGrant>()(
  "settings/LoadSettingsWriteGrant",
  { args: { environmentId: Schema.NullOr(EnvironmentId) }, success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Effect.serviceOption(Environments.Environments);
      return ({ environmentId }) =>
        Option.isNone(environments) || environmentId === null
          ? Effect.succeed(true)
          : environments.value.sessionGrants(environmentId).pipe(
              Effect.map(
                (grants) => !grants.authenticated || grants.scopes.includes(AuthSettingsWriteScope),
              ),
              Effect.orElseSucceed(() => true),
            );
    }),
  );
}
