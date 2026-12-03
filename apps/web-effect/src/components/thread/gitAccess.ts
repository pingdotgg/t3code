import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import * as Environments from "../../services/Environments.ts";

export const GitAccess = Schema.Struct({
  /** apps/web `AuthSourceControlWriteScope`: commit, push, pull and publish. */
  sourceControlWrite: Schema.Boolean,
  /** apps/web `AuthOrchestrationOperateScope`: open files, follow a new branch on the thread. */
  orchestrationOperate: Schema.Boolean,
});
export type GitAccess = typeof GitAccess.Type;

/** What this client's session may do with git on an environment; the server stays authoritative. */
export class GetGitAccess extends Query.Service<GetGitAccess>()("thread/GetGitAccess", {
  args: { environmentId: EnvironmentId },
  success: GitAccess,
  error: Environments.SessionGrantsError,
  staleTime: "1 minute",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.sessionGrants(environmentId).pipe(
          Effect.map((grants) => ({
            sourceControlWrite:
              grants.authenticated && grants.scopes.includes(AuthSourceControlWriteScope),
            orchestrationOperate:
              grants.authenticated && grants.scopes.includes(AuthOrchestrationOperateScope),
          })),
        );
    }),
  );
}
