import { spacesFeature } from "@t2code/client-runtime/state/spaces";
import { AuthOrchestrationOperateScope } from "@t2code/contracts/auth";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceId } from "@t2code/contracts/spaces";
import { lazy, Suspense } from "react";
import { create } from "zustand";

import { useEnvironment } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { useSpacesDriveAccess, useSpacesEnvironments } from "~/state/spaces";

const SpaceDriveImportDialog = lazy(() => import("./SpaceDriveImportDialog"));

export interface SpaceDriveImportTarget {
  readonly environmentId: EnvironmentId;
  /** Absent: the environment's default space. */
  readonly spaceId?: SpaceId | undefined;
}

const useDialogStore = create<{ readonly target: SpaceDriveImportTarget | null }>(() => ({
  target: null,
}));

/** Does nothing while the dialog is open, so a running import is never replaced. */
export function openSpaceDriveImport(target: SpaceDriveImportTarget): void {
  if (useDialogStore.getState().target === null) useDialogStore.setState({ target });
}

export function SpaceDriveImportDialogHost() {
  const target = useDialogStore((state) => state.target);
  if (target === null) return null;
  return (
    <Suspense fallback={null}>
      <SpaceDriveImportDialog
        target={target}
        onClose={() => useDialogStore.setState({ target: null })}
      />
    </Suspense>
  );
}

type Settings = { readonly spacesEnabled?: boolean; readonly googleDriveEnabled?: boolean };
const driveOn = (settings: Settings | undefined) =>
  settings?.spacesEnabled === true && settings.googleDriveEnabled === true;

export function useSpaceDriveImportAvailable(environmentId: EnvironmentId): boolean {
  const { supported, canRead, canOperate } = useSpacesDriveAccess(environmentId);
  const settings = useEnvironment(environmentId)?.serverConfig?.settings;
  return supported && canRead && canOperate && driveOn(settings);
}

/** Every environment an import can go to. */
export function useSpaceDriveImportEnvironments(): ReadonlyArray<EnvironmentId> {
  const environments = useSpacesEnvironments();
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  return environments
    .filter(
      (environment) =>
        operable.has(environment.environmentId) &&
        environment.connection.phase === "connected" &&
        spacesFeature(environment.serverConfig?.environment.capabilities.spaces, "googleDrive") &&
        driveOn(environment.serverConfig?.settings),
    )
    .map((environment) => environment.environmentId);
}
