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

export type LoadSkipReason = "no-sample" | "stale-sample" | "excluded" | "cpu-full" | "memory-full";

export type LoadScore =
  | { readonly score: number; readonly skip?: undefined }
  | { readonly score?: undefined; readonly skip: LoadSkipReason };

const LOAD_SAMPLE_FRESH_MS = 15_000;

/** The weight of a machine nobody set a preference for; it scores at factor 1. */
export const NEUTRAL_LOAD_WEIGHT = 50;

/** Factor of the highest weight (Prefer, 100) over the neutral one. */
const PREFERRED_FACTOR = 8;

/**
 * Below this much free RAM a machine is skipped whatever its weight: a strong preference must not
 * put a session on a host that is about to run out of memory, which crashes all its sessions.
 */
const MIN_FREE_MEMORY_BYTES = 2 * 1024 ** 3;

/**
 * Free RAM above this counts no more: past it a host has room for many more sessions, and the
 * score should then follow CPU and the weight instead of the biggest RAM.
 */
const FREE_MEMORY_CAP_BYTES = 32 * 1024 ** 3;

/**
 * Exponential around the neutral 50: Prefer (100) counts 8x, Less often (25) about 1/3. A linear
 * weight made Prefer only 2x, which a few more cores on another machine cancelled out.
 */
export function loadWeightFactor(weight: number): number {
  return PREFERRED_FACTOR ** ((weight - NEUTRAL_LOAD_WEIGHT) / NEUTRAL_LOAD_WEIGHT);
}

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
 * `weight factor × cores × (1 − CPU) × free GB` (capped at 32): free RAM in GB, not as a share,
 * because the headroom in GB decides how many more sessions fit before a host runs out of RAM.
 * RAM a fleet share or lease holds counts as taken even while its job has not started, so a
 * session does not land where a build is about to run.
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
  const freeMemoryBytes = Math.max(0, resources.availableMemoryBytes - reserved);
  if (
    freeMemoryBytes / resources.totalMemoryBytes <= 0.05 ||
    freeMemoryBytes < MIN_FREE_MEMORY_BYTES
  ) {
    return { skip: "memory-full" };
  }
  return {
    score:
      loadWeightFactor(weight) *
      resources.cpuCount *
      (1 - resources.cpuUtilization) *
      (Math.min(freeMemoryBytes, FREE_MEMORY_CAP_BYTES) / 1024 ** 3),
  };
}

/** The candidate with the highest score, or null when every one is skipped. */
export function chooseByLoad(candidates: ReadonlyArray<LoadCandidate>, now: number): string | null {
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
