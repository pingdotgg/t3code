import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as Environments from "../../services/Environments.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";

/** What this client's session may do with a thread's terminals, as apps/web's scope checks. */
export const TerminalAccess = Schema.Struct({
  /** Type, open, split and close terminals. */
  operate: Schema.Boolean,
  /** Open terminal URLs in the in-app preview. */
  preview: Schema.Boolean,
  /** Open file paths printed in output, which needs both to stat and to open them. */
  openPaths: Schema.Boolean,
});
export type TerminalAccess = typeof TerminalAccess.Type;

/**
 * The thread environment's session grants. Provide it under that environment: it asks the
 * environment its own client reaches. `environmentId` and `threadId` only key the cache entry.
 */
export class GetTerminalAccess extends Query.Service<GetTerminalAccess>()(
  "terminal/GetTerminalAccess",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId), threadId: ThreadId },
    success: TerminalAccess,
    error: Environments.SessionGrantsError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      const environments = yield* Environments.Environments;
      return () =>
        Effect.gen(function* () {
          const grants = yield* environments.sessionGrants(yield* rpc.environmentId);
          const has = (scope: (typeof grants.scopes)[number]) =>
            grants.authenticated && grants.scopes.includes(scope);
          return {
            operate: has(AuthTerminalOperateScope),
            preview: has(AuthPreviewOperateScope),
            openPaths: has(AuthOrchestrationOperateScope) && has(AuthFilesystemReadScope),
          };
        });
    }),
  );
}
