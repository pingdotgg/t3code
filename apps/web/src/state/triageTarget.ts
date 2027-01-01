import type { HelpTopic } from "@t3tools/client-runtime/help";
import {
  createHelpEnvironmentIdsAtom,
  pickHelpEnvironment,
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

// Both actions require the orchestration operate scope.
export const helpEnvironmentIdsAtom = createHelpEnvironmentIdsAtom({
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
  permissionAtom: (environmentId) => serverEnvironment.prepareTriage.permissionAtom(environmentId),
});

const connectedIdsAtom = environmentSummaries.connectedEnvironmentIdsAtom;

/** Whether a window that just opened knows which machine to use. */
export const helpLaunchReadyAtom = Atom.family((topic: HelpTopic) =>
  Atom.make((get) => {
    const eligible = get(helpEnvironmentIdsAtom(topic));
    const primary = get(primaryEnvironmentIdAtom);
    if (primary !== null) {
      if (eligible.includes(primary) && get(connectedIdsAtom).includes(primary)) return true;
      // A remote machine may be ready first and must not be picked while this one could still be.
      const presentation = get(environmentPresentations.presentationAtom(primary));
      const phase = presentation?.connection.phase;
      if (phase === "available" || phase === "connecting") return false;
      const answered =
        presentation?.serverConfig != null &&
        !AsyncResult.isInitial(get(environmentSession.sessionStateAtom(primary)));
      if (phase === "connected" && !answered) return false;
    }
    return get(connectedIdsAtom).some((id) => eligible.includes(id));
  }).pipe(Atom.withLabel("web-help-launch-ready")),
);

export function resolveHelpTarget(input: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly eligible: ReadonlyArray<EnvironmentId>;
  readonly primary: EnvironmentId | null;
  readonly onScreen: EnvironmentId | null;
}) {
  const environmentId = pickHelpEnvironment({
    onScreen: input.onScreen,
    primary: input.primary,
    connected: input.environments
      .filter((environment) => environment.connection.phase === "connected")
      .map((environment) => environment.environmentId),
    eligible: (id) => input.eligible.includes(id),
  });
  const target =
    input.environments.find((environment) => environment.environmentId === environmentId) ?? null;
  const available =
    target?.connection.phase === "connected" && input.eligible.includes(target.environmentId);
  return { target, environmentId: available ? target.environmentId : null };
}

export function readRouteEnvironmentId(target: ThreadRouteTarget | null): EnvironmentId | null {
  if (target === null) return null;
  return target.kind === "server"
    ? target.threadRef.environmentId
    : (useComposerDraftStore.getState().getDraftSession(target.draftId)?.environmentId ?? null);
}
