import { describe, expect, it } from "@effect/vitest";

import { primaryPostgresCpu } from "./databaseHealth.ts";

const series = (container: string, role: string, value: number) =>
  `planetscale_pods_cpu_util_percentages{cluster="us-west-2",planetscale_container="${container}",planetscale_database_branch_id="b",planetscale_role="${role}"} ${value} 1796803080000`;

describe("primaryPostgresCpu", () => {
  it("reads the primary's postgres container, not replicas or sidecars", () => {
    const scrape = [
      "# TYPE planetscale_pods_cpu_util_percentages gauge",
      series("pgbouncer", "primary", 0.09),
      series("postgres", "replica", 4.26),
      series("walg-daemon", "primary", 0.55),
      series("postgres", "primary", 59.14),
    ].join("\n");

    expect(primaryPostgresCpu(scrape)).toBe(59.14);
    expect(primaryPostgresCpu(series("postgres", "replica", 4.26))).toBeUndefined();
  });
});
