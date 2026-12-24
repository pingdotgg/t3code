import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SandboxStatusInput } from "@t3tools/contracts/sandbox";

import { useEnvironmentQuery } from "../../state/query";
import {
  sandboxProfileSettingsAtom,
  sandboxStatusAtom,
  sandboxTeamAtom,
} from "../../state/sandbox";

/** The sandboxes and profiles a host lists, or the control plane's own in direct mode. */
export function useSandboxStatus(hostId: EnvironmentId | null, input: SandboxStatusInput = {}) {
  return useEnvironmentQuery(hostId === null ? null : sandboxStatusAtom(hostId, input));
}

/** A profile's settings on the control plane, through a host or asked directly. */
export function useSandboxProfileSettings(hostId: EnvironmentId | null, profile: string) {
  return useEnvironmentQuery(hostId === null ? null : sandboxProfileSettingsAtom(hostId, profile));
}

/** Who may sign in to the control plane, through a host or asked directly. */
export function useSandboxTeam(hostId: EnvironmentId | null) {
  return useEnvironmentQuery(hostId === null ? null : sandboxTeamAtom(hostId));
}
