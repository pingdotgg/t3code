import { pickTriageEnvironment } from "@t3tools/client-runtime/state/triage-target";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useComposerDraftStore } from "../composerDraftStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import type { EnvironmentPresentation } from "./environments";

export const supportsTriage = (environment: EnvironmentPresentation | null) =>
  environment?.serverConfig?.environment.capabilities.triage === true;

export function resolveTriageTarget(input: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly primary: EnvironmentId | null;
  readonly onScreen: EnvironmentId | null;
}): EnvironmentPresentation | null {
  const find = (environmentId: EnvironmentId | null) =>
    input.environments.find((environment) => environment.environmentId === environmentId) ?? null;
  return find(
    pickTriageEnvironment({
      onScreen: input.onScreen,
      primary: input.primary,
      connected: input.environments
        .filter((environment) => environment.connection.phase === "connected")
        .map((environment) => environment.environmentId),
      supportsTriage: (environmentId) => supportsTriage(find(environmentId)),
    }),
  );
}

export function readRouteEnvironmentId(target: ThreadRouteTarget | null): EnvironmentId | null {
  if (target === null) return null;
  return target.kind === "server"
    ? target.threadRef.environmentId
    : (useComposerDraftStore.getState().getDraftSession(target.draftId)?.environmentId ?? null);
}
