import type { EnvironmentId, ManagedPolicySummary } from "@t3tools/contracts";

import { useManagedPolicy, usePrimaryManagedPolicy } from "../state/managedPolicy";

interface PlanaCapabilities {
  readonly modelPicker: boolean;
  readonly gitControls: boolean;
  readonly accessControls: boolean;
  readonly workspaceDetails: boolean;
  readonly devPanels: boolean;
  readonly devCommands: boolean;
  readonly allowedSettingsSections: ReadonlyArray<string> | null;
}

function resolvePlanaCapabilities(
  managedPolicy: ManagedPolicySummary | undefined,
): PlanaCapabilities {
  const limits = managedPolicy?.limits;
  return {
    modelPicker: limits?.modelPicker !== false,
    gitControls: limits?.gitControls !== false,
    accessControls: limits?.accessControls !== false,
    workspaceDetails: limits?.workspaceDetails !== false,
    devPanels: limits?.devPanels !== false,
    devCommands: limits?.devCommands !== false,
    allowedSettingsSections: limits?.allowedSettingsSections ?? null,
  };
}

export function isSettingsSectionAllowed(
  allowedSettingsSections: ReadonlyArray<string> | null,
  pathname: string,
): boolean {
  if (allowedSettingsSections === null) return true;
  return allowedSettingsSections.includes(pathname);
}

export function usePlanaCapabilities(
  environmentId: EnvironmentId | null | undefined,
): PlanaCapabilities {
  return resolvePlanaCapabilities(useManagedPolicy(environmentId));
}

export function usePrimaryPlanaCapabilities(): PlanaCapabilities {
  return resolvePlanaCapabilities(usePrimaryManagedPolicy());
}
