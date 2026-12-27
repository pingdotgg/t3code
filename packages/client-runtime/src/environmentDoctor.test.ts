// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import type { DoctorCheckResult, DoctorReport } from "@t3tools/contracts/environmentDoctor";
import { mSource } from "gt-i18n";
import { it, expect } from "vite-plus/test";
import { groupDoctorChecks, doctorSummary } from "./environmentDoctor.ts";

it("keeps skipped checks out of health and prioritizes failures within the selected category", () => {
  const checks: DoctorCheckResult[] = (["ok", "skipped", "warning", "error"] as const).map(
    (status) => ({
      category: "agents",
      id: status,
      title: status,
      status,
      summary: "",
      detail: "",
      version: null,
      fixActions: [],
    }),
  );
  const report: DoctorReport = {
    platform: "linux",
    arch: "x64",
    checkedAt: "2026-01-02T00:00:00.000Z",
    summary: { error: 1, warning: 1, ok: 1, skipped: 1 },
    checks,
  };
  expect(groupDoctorChecks(checks, "agents")[0]?.rows.map((c) => c.status)).toEqual([
    "error",
    "warning",
    "ok",
    "skipped",
  ]);
  expect(groupDoctorChecks(checks, "vcs")).toEqual([]);
  expect(doctorSummary(report, mSource).score).toBe(33);
  expect(
    doctorSummary({ ...report, summary: { error: 0, warning: 0, ok: 0, skipped: 4 } }, mSource)
      .score,
  ).toBeNull();
});
