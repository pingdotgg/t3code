import { mSource as m } from "gt-react";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t2code/contracts/auth";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  canBrowseSpaces,
  createSpacesEnvironmentAtoms,
  spacesAvailability,
  spacesFeature,
} from "@t2code/client-runtime/state/spaces";
import { createSpacePageNavigationFactory } from "@t2code/client-runtime/spaces";
import * as Atom from "effect/reactivity/Atom";
import { environmentPresentations } from "./presentation";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironment, useEnvironments } from "./environments";
import { useEnvironmentScope, useEnvironmentsWithScope } from "./session";

export const spacesEnvironment = createSpacesEnvironmentAtoms(connectionAtomRuntime, {
  capabilityAtom: Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(environmentPresentations.presentationAtom(environmentId))?.serverConfig?.environment
          .capabilities.spaces,
    ),
  ),
});
export const spacePageNavigation = createSpacePageNavigationFactory({
  resolve: m,
  registry: appAtomRegistry,
  pages: spacesEnvironment.pages,
});

export function useSpacesAvailability(environmentId: EnvironmentId | null) {
  const environment = useEnvironment(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return spacesAvailability({
    connected: environment?.connection.phase === "connected",
    capability: environment?.serverConfig?.environment.capabilities.spaces,
    canRead,
    canOperate,
  });
}

/**
 * What this client may do with Google Drive here. `supported` says the server has it; whether it
 * is turned on is the `googleDriveEnabled` server setting.
 */
export function useSpacesDriveAccess(environmentId: EnvironmentId | null) {
  const environment = useEnvironment(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const supported =
    environment?.connection.phase === "connected" &&
    spacesFeature(environment.serverConfig?.environment.capabilities.spaces, "googleDrive");
  return { supported, canRead, canOperate, canManage };
}

export function useSpacesEnvironments() {
  const { environments } = useEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  return environments.filter((environment) =>
    canBrowseSpaces(
      spacesAvailability({
        connected: environment.connection.phase === "connected",
        capability: environment.serverConfig?.environment.capabilities.spaces,
        canRead: readable.has(environment.environmentId),
        canOperate: false,
      }),
    ),
  );
}
