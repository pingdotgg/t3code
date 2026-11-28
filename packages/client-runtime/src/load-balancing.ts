import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { chooseByLoad, fleetReservationFor } from "@t3tools/shared/loadBalancing";

/**
 * Callers supply only connected machines hosting the project and selected provider. A machine's
 * fleet reservation may come from any candidate's sample: the host running the fleet controller
 * sees the leases on every node.
 */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
  }>,
  now: number,
): string | null {
  const samples = candidates.map((candidate) => candidate.resources);
  return chooseByLoad(
    candidates.map((candidate) => ({
      ...candidate,
      fleetReservedMemoryBytes: fleetReservationFor(candidate.resources?.fleetNode, samples),
    })),
    now,
  );
}
