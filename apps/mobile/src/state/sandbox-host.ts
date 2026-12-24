import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/**
 * The sandbox "host" when a control plane is set: no environment, but this device asking the
 * control plane itself. No real environment has this id (they are UUIDs).
 */
export const CONTROL_PLANE_SANDBOX_HOST = EnvironmentId.make("sbxctl-control-plane");

export function isControlPlaneSandboxHost(
  environmentId: EnvironmentId | string | null | undefined,
): boolean {
  return environmentId === CONTROL_PLANE_SANDBOX_HOST;
}

/** How the control plane is named where a host's label would be: its address, without https. */
export function controlPlaneHostLabel(url: string): string {
  return url.replace(/^https?:\/\//, "");
}
