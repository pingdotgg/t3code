import { RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../../test/render";
import type { WorkLogEntry } from "../../../session-logic";
import { TimelineRowActivityCtx, TimelineRowCtx } from "../timelineRowContext";
import { CommandRunTimelineRow } from "./CommandRunCard";

const runId = RunId.make("run-card-turn");

const at = (second: number) => DateTime.makeUnsafe(`2026-12-03T10:00:0${second}Z`);

function call(
  id: string,
  input: string,
  service: string,
  [start, end]: readonly [number, number | null],
): WorkLogEntry {
  const status = end === null ? "inProgress" : "completed";
  const item = {
    type: "command_execution",
    id,
    threadId: "thread-1",
    input,
    startedAt: at(start),
    completedAt: end === null ? null : at(end),
    exitCode: end === null ? null : 0,
    summary: { view: "mcp-gateway.call", subject: id, service, chips: [] },
  } as never;
  return {
    id,
    createdAt: "2026-12-03T10:00:00Z",
    runId,
    label: "Ran command",
    tone: "tool",
    itemType: "command_execution",
    toolLifecycleStatus: status,
    structuredPayload: item,
    projectedItem: { item } as never,
  };
}

const jira = call("a", "mcp-gateway call jira_get_issue -a issueKey=PROD-1", "Jira", [0, 1]);
const slack = call("b", "mcp-gateway call slack_search -a query=deploy", "Slack", [2, 4]);
const later = call("c", "mcp-gateway call jira_get_issue -a issueKey=PROD-2", "Jira", [5, null]);

function cardRow(entries: WorkLogEntry[], state: { live: boolean; expanded: boolean }) {
  return {
    kind: "command-run" as const,
    id: "command-run:a",
    createdAt: "2026-12-03T10:00:00Z",
    runId,
    program: "mcp-gateway",
    groupId: "work-group:a",
    entries,
    ...state,
  };
}

function setup() {
  const onToggleWorkGroup = vi.fn();
  const ctx = {
    workspaceRoot: "/repo",
    onToggleWorkGroup,
    onToggleWorkEntry: vi.fn(),
    workGroupViewState: { scrollPositions: new Map(), expandedEntries: new Set() },
  } as never;
  const activity = { isWorking: true, isCompacting: false, latestRunId: runId } as never;
  const wrap = (row: ReturnType<typeof cardRow>) => (
    <TimelineRowCtx value={ctx}>
      <TimelineRowActivityCtx value={activity}>
        <CommandRunTimelineRow row={row} />
      </TimelineRowActivityCtx>
    </TimelineRowCtx>
  );
  return { onToggleWorkGroup, wrap };
}

const arrivals = (container: HTMLElement) =>
  container.querySelectorAll(".animate-command-run-row-in").length;

describe("CommandRunTimelineRow", () => {
  it("folds a settled run to a header that toggles its group", async () => {
    const { onToggleWorkGroup, wrap } = setup();
    const row = cardRow([jira, slack], { live: false, expanded: false });
    await using screen = await render(wrap(row));

    const header = screen.getByRole("button", { name: "Consulted Jira and Slack, 2 calls" });
    await expect.element(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toMatch(/PROD-1/);

    await header.click();
    expect(onToggleWorkGroup).toHaveBeenCalledExactlyOnceWith("work-group:a", "command-run:a");

    await screen.rerender(wrap({ ...row, expanded: true }));
    await expect.element(header).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("Get issue")).toBeVisible();
    await expect.element(screen.getByText("“deploy”")).toBeVisible();
    expect(arrivals(screen.container)).toBe(0);
  });

  it("stays open while live and animates only calls that arrive after it mounted", async () => {
    const { wrap } = setup();
    const live = cardRow([jira, slack], { live: true, expanded: false });
    await using screen = await render(wrap(live));

    expect(screen.container.querySelector("button[aria-expanded]")).toBeNull();
    await expect.element(screen.getByText("PROD-1")).toBeVisible();
    expect(arrivals(screen.container)).toBe(0);

    await screen.rerender(wrap({ ...live, entries: [jira, slack, later] }));
    await expect.element(screen.getByText("PROD-2")).toBeVisible();
    expect(arrivals(screen.container)).toBe(1);
    await expect.element(screen.getByText("Consulting Jira and Slack…")).toBeVisible();
  });
});
