import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import type { BotRunReport } from "@t3tools/contracts";
import { render } from "../../../test/render";

const harness = vi.hoisted(() => ({
  resumeCalls: [] as Array<{ environmentId: string; input: { reportId: string } }>,
  queryData: { reports: [] as Array<unknown> },
}));

vi.mock("../../state/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({ data: harness.queryData, isPending: false, error: null }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => (input: { environmentId: string; input: { reportId: string } }) => {
    harness.resumeCalls.push(input);
    return Promise.resolve({});
  },
}));

import { BotRunReportsPanel } from "./BotRunReportsPanel";

const report = (overrides: Partial<BotRunReport>): BotRunReport =>
  ({
    id: "report-1",
    dedupeKey: "key-1",
    sourceKind: "scheduled_task",
    sourceId: "task-1",
    title: "Nightly sweep",
    outcome: "delivered",
    summary: "Shipped three fixes.",
    evidence: [],
    notifiedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }) as BotRunReport;

describe("BotRunReportsPanel", () => {
  it("renders every outcome with its badge", async () => {
    harness.queryData.reports = [
      report({ id: "r1", outcome: "delivered", title: "Delivered run" }),
      report({ id: "r2", outcome: "nothing_new", title: "Quiet run" }),
      report({ id: "r3", outcome: "needs_you", title: "Waiting run" }),
      report({ id: "r4", outcome: "failed", title: "Failed run" }),
    ];
    await using screen = await render(<BotRunReportsPanel environmentId={"env-1" as never} />);
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Delivered run");
    });
    const text = screen.container.textContent ?? "";
    expect(text).toContain("Delivered");
    expect(text).toContain("Nothing new");
    expect(text).toContain("Needs you");
    expect(text).toContain("Failed");
    expect(text).toContain("Quiet, no notification sent");
  });

  it("renders evidence links for threads, workflows and urls", async () => {
    harness.queryData.reports = [
      report({
        id: "r1",
        evidence: [
          { label: "The thread", kind: "thread", reference: "thread-1" },
          { label: "The run", kind: "workflow_run", reference: "run-1" },
          { label: "The site", kind: "url", reference: "https://example.com/x" },
        ],
      }),
    ];
    await using screen = await render(<BotRunReportsPanel environmentId={"env-1" as never} />);
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("The thread");
    });
    const anchors = [...screen.container.querySelectorAll("a")];
    expect(anchors.some((anchor) => anchor.textContent === "The thread")).toBe(true);
    expect(anchors.some((anchor) => anchor.textContent === "The run")).toBe(true);
    expect(
      anchors.some(
        (anchor) => anchor.textContent === "The site" && anchor.href.includes("example.com"),
      ),
    ).toBe(true);
  });

  it("calls resumeBotRunReport with the exact report id", async () => {
    harness.resumeCalls.length = 0;
    harness.queryData.reports = [
      report({
        id: "report-resume",
        outcome: "needs_you",
        resumeTarget: { kind: "workflow_paused", runId: "run-9" },
      }),
    ];
    await using screen = await render(<BotRunReportsPanel environmentId={"env-1" as never} />);
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Resume run");
    });
    const button = [...screen.container.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes("Resume run"),
    );
    expect(button).toBeDefined();
    button!.click();
    await vi.waitFor(() => {
      expect(harness.resumeCalls).toHaveLength(1);
    });
    expect(harness.resumeCalls[0]?.input.reportId).toBe("report-resume");
  });

  it("shows the empty state when there are no reports", async () => {
    harness.queryData.reports = [];
    await using screen = await render(<BotRunReportsPanel environmentId={"env-1" as never} />);
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("No run reports yet");
    });
  });
});
