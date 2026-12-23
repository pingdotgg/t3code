import type { AuthSessionState } from "@t3tools/contracts/auth";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { sessionDeniesScope } from "../state/session.ts";

/**
 * The grant a recording belongs to: a reconnect keeps it, losing permission on its host ends it.
 * Null without a grant, undefined once the host denies it.
 */
export const makeVoiceRecordingGrantAtom = <
  Grant extends { readonly destination: { readonly environmentId: EnvironmentId } },
>(
  grantAtom: Atom.Atom<Grant | null>,
  sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>,
) =>
  Atom.make((get) => {
    const grant = get(grantAtom);
    if (!grant) return null;
    const session = get(sessionStateAtom(grant.destination.environmentId));
    return sessionDeniesScope(session, AuthOrchestrationOperateScope) ? undefined : grant;
  }).pipe(Atom.withLabel("voice-recording-grant"));
