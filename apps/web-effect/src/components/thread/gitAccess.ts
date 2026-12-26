import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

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

/** Unknown until the host answers, which allows; a refused read denies, as apps/web's scope atoms. */
export const accessOf = (result: AsyncResult.AsyncResult<GitAccess, unknown>): GitAccess =>
  AsyncResult.isFailure(result)
    ? { sourceControlWrite: false, orchestrationOperate: false }
    : Option.getOrElse(AsyncResult.value(result), () => ({
        sourceControlWrite: true,
        orchestrationOperate: true,
      }));

/** apps/web canCreateFeatureBranch: write access, and a thread that may follow the new branch. */
export const canCreateFeatureBranch = (access: GitAccess, threadId: ThreadId | null) =>
  access.sourceControlWrite && (threadId === null || access.orchestrationOperate);
