import { NEUTRAL_LOAD_WEIGHT } from "@t3tools/shared/loadBalancing";

export const DEFAULT_LOAD_BALANCING_WEIGHT = NEUTRAL_LOAD_WEIGHT;

export function loadBalancingWeight(
  weights: Readonly<Record<string, number>>,
  environmentId: string,
): number {
  return weights[environmentId] ?? DEFAULT_LOAD_BALANCING_WEIGHT;
}

/** Weights outside 0..100 or not whole numbers are dropped, like the web setting's schema. */
export function sanitizeLoadBalancingWeights(value: unknown): Record<string, number> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        entry[0].trim() !== "" &&
        typeof entry[1] === "number" &&
        Number.isInteger(entry[1]) &&
        entry[1] >= 0 &&
        entry[1] <= 100,
    ),
  );
}
