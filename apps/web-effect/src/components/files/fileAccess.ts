import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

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

/**
 * apps/web's useOpenAssetUrlState reconnects: each session established after the current one. A
 * frame cut off while the connection was away cannot tell, so it loads again.
 */
export const reconnected = (environmentId: EnvironmentId) =>
  Stream.unwrap(
    Effect.map(Effect.serviceOption(EnvironmentSessions.EnvironmentSessions), (sessions) =>
      Option.isNone(sessions)
        ? Stream.empty
        : sessions.value.sessionGeneration(environmentId).pipe(Stream.changes, Stream.drop(1)),
    ),
  );

/**
 * apps/web's fileSaveSessions onWritable: write access, each time a session is established after
 * the current one. A save that failed while disconnected retries once the host answers again.
 */
export const regainedWriteAccess = (environmentId: EnvironmentId) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const sessions = yield* Effect.serviceOption(EnvironmentSessions.EnvironmentSessions);
      const environments = yield* Environments.Environments;
      if (Option.isNone(sessions)) return Stream.empty;
      return sessions.value.sessionGeneration(environmentId).pipe(
        Stream.changes,
        Stream.drop(1),
        Stream.mapEffect(() =>
          environments.sessionGrants(environmentId).pipe(
            Effect.map(
              (grants) => grants.authenticated && grants.scopes.includes(AuthFilesystemWriteScope),
            ),
            Effect.orElseSucceed(() => false),
          ),
        ),
        Stream.filter((writable) => writable),
      );
    }),
  );
