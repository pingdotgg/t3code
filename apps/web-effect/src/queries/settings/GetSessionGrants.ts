import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Query from "effect/ui/Query";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { SessionGrantsResult } from "../../components/settings/connections/connectionsData.ts";
import * as Environments from "../../services/Environments.ts";

/**
 * The scopes this client's session grants on an environment (`null` is the primary), as apps/web's
 * sessionStateAtom: pending until the environment connects, so a page that mounts while it
 * connects still gets an answer, and read again on each connection established after that. A
 * refused or failed read grants nothing and says it failed.
 */
export class GetSessionGrants extends Query.StreamService<GetSessionGrants>()(
  "settings/GetSessionGrants",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: SessionGrantsResult,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const sessions = yield* Effect.serviceOption(EnvironmentSessions.EnvironmentSessions);
      const read = (id: EnvironmentId) =>
        environments.entries.pipe(
          Stream.filter((entries) =>
            entries.some((entry) => entry.environmentId === id && entry.phase === "connected"),
          ),
          Stream.runHead,
          Effect.andThen(environments.sessionGrants(id)),
          Effect.map((grants) => ({ ...grants, failed: false })),
          Effect.orElseSucceed(() => ({ authenticated: false, scopes: [], failed: true })),
        );
      return ({ environmentId }) =>
        Stream.unwrap(
          Effect.map(
            environmentId === null ? environments.rootId : Effect.succeed(environmentId),
            (id) =>
              Option.match(sessions, {
                onNone: () => Stream.fromEffect(read(id)),
                onSome: (sessions) =>
                  sessions.sessionGeneration(id).pipe(
                    Stream.changes,
                    Stream.filter((generation) => generation > 0),
                    Stream.switchMap(() => Stream.fromEffect(read(id))),
                  ),
              }),
          ),
        ).pipe(
          Stream.catch(() => Stream.succeed({ authenticated: false, scopes: [], failed: true })),
        );
    }),
  );
}

/** Whether a read of the grants has answered and includes `scope`. */
export const grantsScope = (grants: SessionGrantsResult | null, scope: string) =>
  grants !== null && grants.authenticated && grants.scopes.includes(scope);
