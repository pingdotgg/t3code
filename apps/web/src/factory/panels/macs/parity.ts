import type { FactoryStatus } from "../../types";

export type MacRecord = NonNullable<FactoryStatus["otherMacs"]>[number];

const PARITY_FIELDS = ["kitCommit", "installDone", "crewsSignedIn", "orcaVersion"] as const;
export type ParityField = (typeof PARITY_FIELDS)[number];

/** A snapshot older than this missed three publishes, which come every five minutes. */
const STALE_AFTER_MS = 15 * 60_000;

/**
 * How old a snapshot is. Read time counts from `ageMs`, which only one clock measured; after a
 * failed read `ageMs` is itself old, so the Mac's own time is used. `null` when neither is known.
 */
export const ageOf = (
  mac: MacRecord,
  source: FactoryStatus["otherMacsSource"],
  now: number,
): number | null => {
  if (mac.ageMs !== null && source?.ok === true) return mac.ageMs + Math.max(0, now - source.at);
  return mac.snapshotAt === null ? null : Math.max(0, now - mac.snapshotAt);
};

export const isStale = (age: number | null) => age === null || age > STALE_AFTER_MS;

/** One comparable text per field, or `null` when that Mac did not say. */
const valueOf = (mac: MacRecord, field: ParityField): string | null => {
  switch (field) {
    case "kitCommit":
      return mac.kitCommit;
    case "orcaVersion":
      return mac.orcaVersion;
    case "installDone":
      return mac.installDone === null ? null : mac.installDone ? "done" : "not done";
    case "crewsSignedIn":
      return mac.crewsSignedIn === null ? null : mac.crewsSignedIn.toSorted().join(",");
  }
};

/**
 * For each Mac in `others`, the labels of every other known Mac (this one included, when it has
 * said) whose value differs on `field`. A Mac that did not say is never flagged, and flags no one.
 */
export const differences = (
  self: MacRecord | undefined,
  others: ReadonlyArray<MacRecord>,
): ReadonlyMap<string, ReadonlyMap<ParityField, ReadonlyArray<string>>> => {
  const all = self === undefined ? others : [self, ...others];
  return new Map(
    others.map((mac) => [
      mac.label,
      new Map(
        PARITY_FIELDS.map((field) => {
          const mine = valueOf(mac, field);
          const differing =
            mine === null
              ? []
              : all
                  .filter((other) => other.label !== mac.label)
                  .filter((other) => {
                    const theirs = valueOf(other, field);
                    return theirs !== null && theirs !== mine;
                  })
                  .map((other) => other.label);
          return [field, differing] as const;
        }),
      ),
    ]),
  );
};
