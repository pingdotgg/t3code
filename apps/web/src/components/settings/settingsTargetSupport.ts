import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { EnvironmentPresentation } from "../../state/environments";
import type { ResolvedSettingsScope } from "./settingsScope";

type Machine = Pick<EnvironmentPresentation, "connection" | "environmentId" | "serverConfig">;

const capability =
  (name: "fastWorktreeCheckout" | "deleteOldToolCalls") =>
  ({ serverConfig }: Machine) =>
    serverConfig?.environment.capabilities[name] === true;

/** Rows that only some machines have. A shared switch needs every selected one, a list just one. */
export const SETTINGS_TARGET_SUPPORT = {
  "worktree-fast-checkout": { on: capability("fastWorktreeCheckout"), needs: "every" },
  "delete-old-tool-calls": { on: capability("deleteOldToolCalls"), needs: "every" },
  // The server drops text generators under a provider allow-list.
  "text-generators": {
    on: ({ serverConfig }: Machine) =>
      serverConfig !== null &&
      serverConfig.managedPolicy?.limits?.providers?.allowedDrivers === undefined,
    needs: "some",
  },
} as const;

/**
 * The machines to choose from when a search result's row is missing for the ones selected, or
 * null when the row is there or no single machine would bring it back.
 */
export function machinesForMissingSettingsTarget(
  targetId: string,
  environments: readonly Machine[],
  scope: Pick<ResolvedSettingsScope, "environmentIds">,
): readonly EnvironmentId[] | null {
  if (!Object.hasOwn(SETTINGS_TARGET_SUPPORT, targetId)) return null;
  const { on, needs } = SETTINGS_TARGET_SUPPORT[targetId as keyof typeof SETTINGS_TARGET_SUPPORT];
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const selected = connected.filter(({ environmentId }) =>
    scope.environmentIds.includes(environmentId),
  );
  if (selected.length > 0 && (needs === "every" ? selected.every(on) : selected.some(on)))
    return null;
  const supporting = connected.filter(on);
  return supporting.length > 0 ? supporting.map(({ environmentId }) => environmentId) : null;
}
