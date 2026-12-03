import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { VerificationReportCard } from "./VerificationReportCard";
import type { VerificationReport } from "@t3tools/contracts";

const base: VerificationReport = {
  verdict: "verified",
  summary: "Evidence proves the work.",
  deterministicChecks: [
    { name: "tests", command: "vp test", status: "passed", exitCode: 0, summary: "all green" },
  ],
  findings: [],
  evidence: [{ label: "diff", kind: "artifact", reference: "src/server.ts" }],
};

describe("VerificationReportCard", () => {
  it("renders a verified report with checks and evidence", async () => {
    await using _screen = await render(<VerificationReportCard report={base} />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Verified");
    });
    expect(document.body.textContent).toContain("Evidence proves the work.");
    expect(document.body.textContent).toContain("tests");
    expect(document.body.textContent).toContain("all green");
    expect(document.body.textContent).toContain("src/server.ts");
  });

  it("renders an unconfirmed report with the checker skipped reason", async () => {
    const report: VerificationReport = {
      ...base,
      verdict: "unconfirmed",
      checkerSkippedReason: "The pipeline has no verification stage.",
    };
    await using _screen = await render(<VerificationReportCard report={report} />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Unconfirmed");
    });
    expect(document.body.textContent).toContain("The checker could not run:");
    expect(document.body.textContent).toContain("The pipeline has no verification stage.");
  });

  it("renders a failed report with failing checks and findings", async () => {
    const report: VerificationReport = {
      ...base,
      verdict: "failed",
      deterministicChecks: [
        { name: "tests", command: "vp test", status: "failed", exitCode: 1, summary: "2 failing" },
      ],
      findings: ['Deterministic check "tests" failed: 2 failing', "Missing a migration."],
    };
    await using _screen = await render(<VerificationReportCard report={report} />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Failed");
    });
    expect(document.body.textContent).toContain("2 failing");
    expect(document.body.textContent).toContain("Missing a migration.");
    expect(document.body.textContent).toContain("exit 1");
  });
});
