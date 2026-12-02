import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  BotRunReport,
  classifyRunOutcomeFromOutput,
  formatRunReportNotification,
  shouldNotifyForRunReport,
} from "./botRunReport.ts";

const decodeReport = Schema.decodeSync(BotRunReport);
const encodeReport = Schema.encodeSync(BotRunReport);

const baseReport = {
  id: "report-1",
  dedupeKey: "scheduled_task:task-1:2026-01-01T00:00:00.000Z:delivered",
  sourceKind: "scheduled_task",
  sourceId: "task-1",
  title: "Nightly sweep",
  outcome: "delivered",
  summary: "Shipped three fixes.",
  evidence: [],
  notifiedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as const;

describe("BotRunReport schema", () => {
  it("round-trips a full report", () => {
    const decoded = decodeReport({
      ...baseReport,
      evidence: [{ label: "Thread", kind: "thread", reference: "thread-1", detail: "Said hello" }],
      resumeTarget: { kind: "thread_approval", threadId: "thread-1", requestId: "req-1" },
    });
    expect(decoded.id).toBe("report-1");
    expect(decoded.evidence[0]?.kind).toBe("thread");
    expect(encodeReport(decoded)).toMatchObject({ id: "report-1" });
  });

  it("accepts every outcome", () => {
    for (const outcome of ["delivered", "nothing_new", "needs_you", "failed"] as const) {
      expect(decodeReport({ ...baseReport, outcome }).outcome).toBe(outcome);
    }
  });
});

describe("classifyRunOutcomeFromOutput", () => {
  it("classifies nothing_new markers", () => {
    expect(
      classifyRunOutcomeFromOutput({
        text: 'Done. <!-- simplycode:run-result {"outcome":"nothing_new"} -->',
      }),
    ).toBe("nothing_new");
    expect(classifyRunOutcomeFromOutput({ text: "scan complete\n[nothing_new]" })).toBe(
      "nothing_new",
    );
    expect(classifyRunOutcomeFromOutput({ text: "OUTCOME: NOTHING_NEW" })).toBe("nothing_new");
  });

  it("classifies workflow statuses", () => {
    expect(classifyRunOutcomeFromOutput({ workflowStatus: "skipped" })).toBe("nothing_new");
    expect(classifyRunOutcomeFromOutput({ workflowStatus: "paused" })).toBe("needs_you");
    expect(classifyRunOutcomeFromOutput({ workflowStatus: "stopped" })).toBe("failed");
    expect(classifyRunOutcomeFromOutput({ workflowStatus: "cancelled" })).toBe("failed");
    expect(classifyRunOutcomeFromOutput({ workflowStatus: "completed" })).toBe("delivered");
  });

  it("classifies workflow result objects", () => {
    expect(classifyRunOutcomeFromOutput({ workflowResult: { outcome: "nothing_new" } })).toBe(
      "nothing_new",
    );
    expect(classifyRunOutcomeFromOutput({ workflowResult: { nothingNew: true } })).toBe(
      "nothing_new",
    );
  });

  it("classifies explicit needs_you and failed markers", () => {
    expect(
      classifyRunOutcomeFromOutput({
        text: '<!-- simplycode:run-result {"outcome":"needs_you"} -->',
      }),
    ).toBe("needs_you");
    expect(
      classifyRunOutcomeFromOutput({
        text: '<!-- simplycode:run-result {"outcome":"failed"} -->',
      }),
    ).toBe("failed");
  });

  it("defaults to delivered for normal text", () => {
    expect(classifyRunOutcomeFromOutput({ text: "Shipped the thing." })).toBe("delivered");
    expect(classifyRunOutcomeFromOutput({})).toBe("delivered");
  });
});

describe("shouldNotifyForRunReport", () => {
  it("never notifies for nothing_new", () => {
    expect(shouldNotifyForRunReport({ outcome: "nothing_new", notifiedAt: null })).toBe(false);
  });

  it("never notifies twice", () => {
    expect(
      shouldNotifyForRunReport({ outcome: "delivered", notifiedAt: "2026-01-01T00:00:00.000Z" }),
    ).toBe(false);
  });

  it("notifies for delivered, needs_you and failed", () => {
    for (const outcome of ["delivered", "needs_you", "failed"] as const) {
      expect(shouldNotifyForRunReport({ outcome, notifiedAt: null })).toBe(true);
    }
  });
});

describe("formatRunReportNotification", () => {
  it("includes outcome, title, summary and evidence", () => {
    const report = decodeReport({
      ...baseReport,
      evidence: [{ label: "Thread", kind: "thread", reference: "thread-1" }],
    });
    const text = formatRunReportNotification(report);
    expect(text).toContain("Delivered");
    expect(text).toContain("Nightly sweep");
    expect(text).toContain("Shipped three fixes.");
    expect(text).toContain("thread-1");
  });
});
