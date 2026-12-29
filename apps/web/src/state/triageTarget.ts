import {
  createTriageEnvironmentIdsAtom,
  pickTriageEnvironment,
} from "@t3tools/client-runtime/state/triage-target";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { useComposerDraftStore } from "../composerDraftStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import type { EnvironmentPresentation } from "./environments";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";

export const triageEnvironmentIdsAtom = createTriageEnvironmentIdsAtom({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  permissionAtom: (environmentId) => serverEnvironment.prepareTriage.permissionAtom(environmentId),
});

/** Whether a window that just opened knows which machine triage starts on. */
export const triageLaunchReadyAtom = Atom.make((get) => {
  const canTriage = get(triageEnvironmentIdsAtom);
  const primary = get(primaryEnvironmentIdAtom);
  if (primary !== null) {
    const phase = get(environmentPresentations.presentationAtom(primary))?.connection.phase;
    // A remote machine may connect first and must not be picked over this one.
    if (phase === "available" || phase === "connecting") return false;
    if (phase === "connected") return canTriage.includes(primary);
  }
  return get(environmentSummaries.connectedEnvironmentIdsAtom).some((id) => canTriage.includes(id));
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
