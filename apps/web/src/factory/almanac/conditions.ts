import type { FactoryStatus } from "../types";

export function deriveWorkingNow(status: FactoryStatus): number | null {
  return status.sources.workers.ok && status.omitted.workers === 0
    ? status.workers.filter((worker) => worker.stage === "building").length
    : null;
}

export type AlmanacCondition =
  | { readonly kind: "crews-live"; readonly count: number }
  | { readonly kind: "crews-capped"; readonly count: number }
  | { readonly kind: "jobs-building"; readonly count: number }
  | { readonly kind: "jobs-unknown" };

export function deriveAlmanacConditions(status: FactoryStatus): ReadonlyArray<AlmanacCondition> {
  const conditions: Array<AlmanacCondition> = [];
  if (status.sources.crews.ok) {
    const live = status.crews.filter((crew) => crew.state === "live").length;
    if (live > 0) conditions.push({ kind: "crews-live", count: live });
    const capped = status.crews.filter((crew) => crew.state === "capped").length;
    if (capped > 0) conditions.push({ kind: "crews-capped", count: capped });
  }
  const building = deriveWorkingNow(status);
  conditions.push(
    building === null ? { kind: "jobs-unknown" } : { kind: "jobs-building", count: building },
  );
  return conditions;
}

export const NEEDS_YOU_TITLE_LIMIT = 120;

/** The first Needs you title, cut in the data so a long one never leans on CSS alone. */
export const boundTitle = (title: string): string =>
  title.length <= NEEDS_YOU_TITLE_LIMIT ? title : `${title.slice(0, NEEDS_YOU_TITLE_LIMIT - 1)}…`;
