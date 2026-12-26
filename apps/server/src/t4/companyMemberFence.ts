import {
  AuthAccessWriteScope,
  companyMemberIdFromSubject,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/** Who a connected session is in the company, and what that lets it change. */
export function makeCompanyMemberFence(
  session: Pick<EnvironmentAuth.AuthenticatedSession, "subject" | "clientLabel" | "scopes">,
  getThreadShell: Orchestrator.OrchestratorV2["Service"]["getThreadShell"],
  canCollaborate?: (threadId: ThreadId, memberId: string) => Effect.Effect<boolean>,
) {
  const memberId = companyMemberIdFromSubject(session.subject) ?? undefined;
  // A teammate who can manage access is an admin here and may change anyone's threads.
  const fencedMemberId = session.scopes.includes(AuthAccessWriteScope) ? undefined : memberId;
  return {
    memberId,
    /** A teammate's messages and answers carry who they are; the owner's carry nothing. */
    author:
      memberId === undefined ? undefined : { memberId, name: session.clientLabel ?? memberId },
    assertMayChange: (threadIds: ReadonlyArray<ThreadId>) =>
      ThreadManagementService.assertMemberMayChange(
        getThreadShell,
        fencedMemberId,
        threadIds,
        canCollaborate,
      ),
    /** Work that runs as the owner, such as routines and imports, stays with the owner and admins. */
    assertNotFenced: (what: string) =>
      fencedMemberId === undefined
        ? Effect.void
        : Effect.fail(
            new EnvironmentAuthorizationError({
              message: `Teammates can't ${what}. Ask the owner or an admin.`,
              requiredScope: AuthAccessWriteScope,
            }),
          ),
  };
}
