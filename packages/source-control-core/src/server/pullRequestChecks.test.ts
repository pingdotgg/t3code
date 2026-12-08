import type { PullRequestCheck, PullRequestCheckStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { dedupeChecks } from "./pullRequestChecks.ts";

function entry(
  name: string,
  status: PullRequestCheckStatus,
  extra: {
    readonly workflowName?: string | null;
    readonly at?: string | null;
    readonly sequence?: number;
  } = {},
): {
  readonly check: PullRequestCheck;
  readonly workflowName: string | null;
  readonly at: string | null;
  readonly sequence?: number;
} {
  return {
    check: { name, status, description: null, url: null },
    workflowName: extra.workflowName ?? null,
    at: extra.at ?? null,
    ...(extra.sequence === undefined ? {} : { sequence: extra.sequence }),
  };
}

describe("dedupeChecks", () => {
  // regression: #20094 runs were compared as timestamp text, picking the older run
  it.each([["2026-10-16T12:00:00+02:00", "2026-10-16T10:30:00Z"]])(
    "keeps the newer instant between %s and %s in either listing order",
    (older, newer) => {
      const oldRun = entry("build", "success", { at: older });
      const newRun = entry("build", "failure", { at: newer });

      expect(
        [
          [oldRun, newRun],
          [newRun, oldRun],
        ].map((runs) => dedupeChecks(runs)[0]?.status),
      ).toEqual(["failure", "failure"]);
    },
  );

  it("takes the higher sequence when instants tie, whichever is listed first", () => {
    const final = entry("build", "success", { at: "2026-10-12T10:14:29Z", sequence: 15 });
    const pending = entry("build", "pending", { at: "2026-10-12T10:14:29Z", sequence: 14 });

    expect(
      [
        [final, pending],
        [pending, final],
      ].map((runs) => dedupeChecks(runs)[0]?.status),
    ).toEqual(["success", "success"]);
  });

  it("holds a check at the place it first appeared, so a re-run does not reshuffle the list", () => {
    const checks = dedupeChecks([
      entry("lint", "success", { workflowName: "CI", at: "2026-08-11T16:00:00Z" }),
      entry("test", "success", { workflowName: "CI", at: "2026-08-11T16:00:00Z" }),
      entry("lint", "failure", { workflowName: "CI", at: "2026-08-11T18:00:00Z" }),
    ]);

    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ["lint", "failure"],
      ["test", "success"],
    ]);
  });

  it("takes the last copy when neither run is dated, which is how an update is listed", () => {
    const checks = dedupeChecks([entry("build", "pending"), entry("build", "failure")]);

    expect(checks.map((check) => check.status)).toEqual(["failure"]);
  });

  it("keeps two workflows that name a job the same thing, and says which is which", () => {
    const checks = dedupeChecks([
      entry("build", "success", { workflowName: "CI", at: "2026-08-11T16:00:00Z" }),
      entry("build", "failure", { workflowName: "Release", at: "2026-08-11T16:00:00Z" }),
    ]);

    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ["Release / build", "failure"],
      ["CI / build", "success"],
    ]);
  });

  // regression: #51133 a newer skipped run must not hide or replace an older run that executed
  it("keeps a non-skipped run over a newer skipped run in either listing order", () => {
    const failed = entry("e2e", "failure", { workflowName: "CI", at: "2026-10-30T10:00:00Z" });
    const skipped = entry("e2e", "skipped", { workflowName: "CI", at: "2026-10-30T10:05:00Z" });

    expect(
      [
        [failed, skipped],
        [skipped, failed],
      ].map((runs) => dedupeChecks(runs)[0]?.status),
    ).toEqual(["failure", "failure"]);
  });

  it("keeps the newer skipped run when both runs were skipped", () => {
    const older = entry("e2e", "skipped", { workflowName: "CI", at: "2026-10-30T10:00:00Z" });
    const newer = entry("e2e", "skipped", { workflowName: "CI", at: "2026-10-30T10:05:00Z" });

    expect(dedupeChecks([older, newer])).toHaveLength(1);
    expect(dedupeChecks([older, newer])[0]?.status).toBe("skipped");
  });
});
