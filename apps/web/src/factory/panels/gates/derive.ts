import type { FactoryStatus } from "../../types";

type Project = FactoryStatus["projects"][number];
export type GatePull = Project["pullRequests"][number];

export interface GateRow {
  readonly project: string;
  readonly pull: GatePull;
  /** Null when either family is not collected, never a guess. */
  readonly sameFamily: boolean | null;
}

const sameFamilyOf = (pull: GatePull) =>
  pull.builderFamily && pull.reviewerFamily
    ? pull.builderFamily.toLowerCase() === pull.reviewerFamily.toLowerCase()
    : null;

/** Open pull requests first, then merged ones, newest first. */
export function gateRows(status: FactoryStatus): ReadonlyArray<GateRow> {
  const rows = status.projects.flatMap((project) =>
    project.pullRequests.map((pull) => ({
      project: project.name,
      pull,
      sameFamily: sameFamilyOf(pull),
    })),
  );
  const stamp = (row: GateRow) => row.pull.mergedAt ?? row.pull.createdAt;
  return rows.toSorted(
    (a, b) =>
      Number(b.pull.state === "open") - Number(a.pull.state === "open") || stamp(b) - stamp(a),
  );
}

export interface ReviewerLoad {
  readonly id: "reviewer-a" | "reviewer-b";
  readonly name: string;
  readonly family: string | null;
  /** Null means not collected. */
  readonly waiting: number | null;
}

/** Open pull requests with a pending verdict, counted by the family that must review them. */
export function reviewerLoad(status: FactoryStatus): ReadonlyArray<ReviewerLoad> {
  const pending = status.projects
    .flatMap((project) => project.pullRequests)
    .filter((pull) => pull.state === "open" && pull.gates?.verdict === "pending");
  return (["reviewer-a", "reviewer-b"] as const).map((id) => {
    const seat = status.seats?.find((candidate) => candidate.id === id);
    const name = id === "reviewer-a" ? "Reviewer A" : "Reviewer B";
    if (!seat) return { id, name, family: null, waiting: null };
    const counted =
      seat.reviewsWaiting ??
      (status.sources.pullRequests.ok
        ? seat.crew === null
          ? null
          : pending.filter(
              (pull) => pull.reviewerFamily?.toLowerCase() === seat.crew?.toLowerCase(),
            ).length
        : null);
    return { id, name: seat.name, family: seat.crew, waiting: counted };
  });
}
