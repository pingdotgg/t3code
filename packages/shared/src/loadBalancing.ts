/** What a host reports about its load; `HostResourcesSnapshot` in contracts has this shape. */
export interface LoadSample {
  readonly sampledAt: number;
  readonly cpuUtilization: number | null;
  readonly cpuCount: number;
  readonly availableMemoryBytes: number;
  readonly totalMemoryBytes: number;
  /** This host's name in the fleet, when a fleet controller is reachable from it. */
  readonly fleetNode?: string | undefined;
  /** RAM fleet leases hold, by fleet node, as this host's fleet controller sees them. */
  readonly fleetReservedMemoryBytes?: Readonly<Record<string, number>> | undefined;
}

export interface LoadCandidate {
  readonly environmentId: string;
  readonly resources: LoadSample | null;
  /** Receipt time on the deciding machine avoids comparing clocks on different machines. */
  readonly receivedAt?: number | undefined;
  readonly weight: number;
  /** RAM fleet holds on this machine; defaults to what its own sample reports for itself. */
  readonly fleetReservedMemoryBytes?: number | undefined;
}

export type LoadSkipReason =
  | "no-sample"
  | "stale-sample"
  | "excluded"
  | "cpu-full"
  | "memory-full";

export type LoadScore =
  | { readonly score: number; readonly skip?: undefined }
  | { readonly score?: undefined; readonly skip: LoadSkipReason };

export const LOAD_SAMPLE_FRESH_MS = 15_000;

/** RAM fleet holds on `node`, as any of the samples reports it. */
export function fleetReservationFor(
  node: string | undefined,
  samples: ReadonlyArray<LoadSample | null>,
): number {
  if (node === undefined) return 0;
  let reserved = 0;
  for (const sample of samples) {
    const bytes = sample?.fleetReservedMemoryBytes?.[node];
    if (bytes !== undefined && Number.isFinite(bytes)) reserved = Math.max(reserved, bytes);
  }
  return reserved;
}

/**
 * `weight × cores × (1 − CPU) × free RAM share`. RAM a fleet share or lease holds counts as taken
 * even while its job has not started, so a session does not land where a build is about to run.
 */
export function scoreLoad(candidate: LoadCandidate, now: number): LoadScore {
  const { resources, weight } = candidate;
  if (!Number.isFinite(weight) || weight <= 0) return { skip: "excluded" };
  if (
    !resources ||
    resources.cpuUtilization === null ||
    resources.totalMemoryBytes <= 0 ||
    resources.cpuCount <= 0
  ) {
    return { skip: "no-sample" };
  }
  const sampledAt = candidate.receivedAt ?? resources.sampledAt;
  if (now - sampledAt > LOAD_SAMPLE_FRESH_MS || sampledAt > now + 5_000) {
    return { skip: "stale-sample" };
  }
  if (resources.cpuUtilization >= 0.95) return { skip: "cpu-full" };
  const reserved =
    candidate.fleetReservedMemoryBytes ?? fleetReservationFor(resources.fleetNode, [resources]);
  const memoryAvailable =
    Math.max(0, resources.availableMemoryBytes - reserved) / resources.totalMemoryBytes;
  if (memoryAvailable <= 0.05) return { skip: "memory-full" };
  return { score: weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable };
}

/** The candidate with the highest score, or null when every one is skipped. */
export function chooseByLoad(
  candidates: ReadonlyArray<LoadCandidate>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const { score } = scoreLoad(candidate, now);
    if (score !== undefined && score > bestScore) {
      selected = candidate.environmentId;
      bestScore = score;
    }
  }
  return selected;
}
