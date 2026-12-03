import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { BotId, TeamId } from "./bot.ts";
import {
  buildVerificationPipelineTemplate,
  isVerificationReport,
  resolveVerificationVerdict,
  VerificationReport,
  type DeterministicCheckResult,
} from "./verificationEvidence.ts";

const encodeReport = Schema.encodeSync(VerificationReport);
const decodeReport = Schema.decodeSync(VerificationReport);
const decodeTeamId = Schema.decodeSync(TeamId);
const decodeBotId = Schema.decodeSync(BotId);

const check = (partial: Partial<DeterministicCheckResult>): DeterministicCheckResult => ({
  name: "tests",
  command: "vp test",
  status: "passed",
  exitCode: 0,
  summary: "all green",
  ...partial,
});

describe("resolveVerificationVerdict", () => {
  it("a failed deterministic check overrides a verified checker verdict", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [check({ status: "failed", exitCode: 1, summary: "2 failing" })],
      checkerVerdict: "verified",
      checkerFindings: [],
      checkerSummary: "looks done",
      checkerEvidence: [{ label: "diff", kind: "artifact", reference: "src/a.ts" }],
    });
    expect(report.verdict).toBe("failed");
    expect(report.findings.some((finding) => finding.includes("tests"))).toBe(true);
    expect(report.evidence[0]).toMatchObject({ kind: "check", label: "tests" });
    expect(report.evidence.some((item) => item.label === "diff")).toBe(true);
  });

  it("an errored deterministic check is also conclusive", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [check({ status: "error", exitCode: null, summary: "crashed" })],
      checkerVerdict: "verified",
      checkerFindings: [],
      checkerSummary: "looks done",
      checkerEvidence: [],
    });
    expect(report.verdict).toBe("failed");
  });

  it("an unavailable checker caps the verdict at unconfirmed with the reason", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [check({})],
      checkerVerdict: null,
      checkerFindings: [],
      checkerSummary: "",
      checkerEvidence: [],
      checkerSkippedReason: "The checker thread never launched.",
    });
    expect(report.verdict).toBe("unconfirmed");
    expect(report.checkerSkippedReason).toBe("The checker thread never launched.");
  });

  it("checker unconfirmed stays unconfirmed", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [check({})],
      checkerVerdict: "unconfirmed",
      checkerFindings: ["could not see the diff"],
      checkerSummary: "not sure",
      checkerEvidence: [],
    });
    expect(report.verdict).toBe("unconfirmed");
  });

  it("checker failed stays failed", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [check({})],
      checkerVerdict: "failed",
      checkerFindings: ["missing migration"],
      checkerSummary: "not done",
      checkerEvidence: [],
    });
    expect(report.verdict).toBe("failed");
  });

  it("passing and skipped checks plus a verified checker verdict is verified", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [check({}), check({ name: "lint", status: "skipped", exitCode: null })],
      checkerVerdict: "verified",
      checkerFindings: [],
      checkerSummary: "proven correct",
      checkerEvidence: [{ label: "output", kind: "check", reference: "vp test" }],
    });
    expect(report.verdict).toBe("verified");
    expect(report.summary).toBe("proven correct");
    expect(report.findings).toEqual([]);
  });
});

describe("isVerificationReport", () => {
  it("accepts a decoded report and rejects other values", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [],
      checkerVerdict: "verified",
      checkerFindings: [],
      checkerSummary: "done",
      checkerEvidence: [],
    });
    expect(isVerificationReport(report)).toBe(true);
    expect(isVerificationReport({ verdict: "verified" })).toBe(false);
    expect(isVerificationReport(null)).toBe(false);
    expect(isVerificationReport("verified")).toBe(false);
  });

  it("round-trips through Schema encode/decode", () => {
    const report = resolveVerificationVerdict({
      deterministicChecks: [check({})],
      checkerVerdict: "verified",
      checkerFindings: [],
      checkerSummary: "done",
      checkerEvidence: [],
    });
    const encoded = encodeReport(report);
    const decoded = decodeReport(encoded);
    expect(decoded).toEqual(report);
  });
});

describe("buildVerificationPipelineTemplate", () => {
  it("builds a valid two-stage work plus review pipeline looping back to work", () => {
    const draft = buildVerificationPipelineTemplate({
      teamId: decodeTeamId("team-1"),
      workerBotId: decodeBotId("bot-worker"),
      checkerBotId: decodeBotId("bot-checker"),
    });
    expect(draft.stages).toHaveLength(2);
    const work = draft.stages[0]!;
    const verify = draft.stages[1]!;
    expect(work).toMatchObject({ id: "work", kind: "work", botId: "bot-worker" });
    expect(verify).toMatchObject({ id: "verify", kind: "review", botId: "bot-checker" });
    expect(verify.onFail).toBe("work");
    expect(verify.instructions).toContain("independent checker");
    expect(work.instructions).toContain("artifact");
  });
});
