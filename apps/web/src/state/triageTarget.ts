import {
  createTriageEnvironmentIdsAtom,
  pickTriageEnvironment,
} from "@t3tools/client-runtime/state/triage-target";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { useComposerDraftStore } from "../composerDraftStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import type { EnvironmentPresentation } from "./environments";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const triageEnvironmentIdsAtom = createTriageEnvironmentIdsAtom({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  permissionAtom: (environmentId) => serverEnvironment.prepareTriage.permissionAtom(environmentId),
});

const connectedIdsAtom = environmentSummaries.connectedEnvironmentIdsAtom;

/** Whether a window that just opened knows which machine triage starts on. */
export const triageLaunchReadyAtom = Atom.make((get) => {
  const canTriage = get(triageEnvironmentIdsAtom);
  const primary = get(primaryEnvironmentIdAtom);
  if (primary !== null) {
    if (canTriage.includes(primary) && get(connectedIdsAtom).includes(primary)) return true;
    // A remote machine may be ready first and must not be picked while this one could still be.
    const presentation = get(environmentPresentations.presentationAtom(primary));
    const phase = presentation?.connection.phase;
    if (phase === "available" || phase === "connecting") return false;
    const answered =
      presentation?.serverConfig != null &&
      !AsyncResult.isInitial(get(environmentSession.sessionStateAtom(primary)));
    if (phase === "connected" && !answered) return false;
  }
  return get(connectedIdsAtom).some((id) => canTriage.includes(id));
}).pipe(Atom.withLabel("web-triage-launch-ready"));

export function resolveTriageTarget(input: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly canTriage: ReadonlyArray<EnvironmentId>;
  readonly primary: EnvironmentId | null;
  readonly onScreen: EnvironmentId | null;
}): EnvironmentPresentation | null {
  const environmentId = pickTriageEnvironment({
    onScreen: input.onScreen,
    primary: input.primary,
    connected: input.environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
    canTriage: (id) => input.canTriage.includes(id),
  });
  return (
    input.environments.find((environment) => environment.environmentId === environmentId) ?? null
  );
}

export function readRouteEnvironmentId(target: ThreadRouteTarget | null): EnvironmentId | null {
  if (target === null) return null;
  return target.kind === "server"
    ? target.threadRef.environmentId
    : (useComposerDraftStore.getState().getDraftSession(target.draftId)?.environmentId ?? null);
}
