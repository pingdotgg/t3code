import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";

import {
  AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
  agentActivityWidgetTimeline,
} from "./agentActivityWidgetTimeline";

const now = Date.parse("2026-10-18T10:00:00.000Z");

type Row = RelayAgentActivityAggregateState["activities"][number];

function row(phase: Row["phase"], status: string): Row {
  return {
    environmentId: "env-1" as EnvironmentId,
    threadId: `thread-${phase}` as ThreadId,
    projectTitle: "t3code",
    threadTitle: `Thread ${phase}`,
    modelTitle: "GPT-5.5",
    phase,
    status,
    updatedAt: "2026-10-18T09:59:00.000Z",
    deepLink: `/threads/env-1/thread-${phase}`,
  };
}

function aggregate(activities: ReadonlyArray<Row>): RelayAgentActivityAggregateState {
  return {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: activities.filter((row) => row.phase !== "completed" && row.phase !== "failed")
      .length,
    updatedAt: "2026-10-18T09:59:00.000Z",
    activities,
  };
}

describe("agentActivityWidgetTimeline", () => {
  it("carries the full waiting count until expiry and falls back to the preview for legacy snapshots", () => {
    const preview = Array.from({ length: 5 }, (_, index) => ({
      ...row("waiting_for_input", "Input"),
      threadId: `thread-${index}` as ThreadId,
    }));
    const snapshot = { ...aggregate(preview), activeCount: 8 };
    const timeline = agentActivityWidgetTimeline(
      { kind: "snapshot", aggregate: { ...snapshot, attentionCount: 8 } },
      now,
    );
    expect(timeline.map(({ props }) => props.attentionCount)).toEqual([8, 0]);
    expect(timeline[0]?.props.text?.needAttention["8"]).toBe("8 need attention");
    const legacy = agentActivityWidgetTimeline({ kind: "snapshot", aggregate: snapshot }, now);
    expect(legacy[0]?.props.attentionCount).toBe(5);
  });

  it("marks unfinished rows out of date once the widget can no longer vouch for them", () => {
    const timeline = agentActivityWidgetTimeline(
      {
        kind: "snapshot",
        aggregate: aggregate([row("running", "Working"), row("completed", "Done")]),
      },
      now,
    );

    expect(timeline.map((entry) => entry.date.getTime())).toEqual([
      now,
      now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
    ]);
    expect(timeline[0]?.props.activities.map((entry) => entry.phase)).toEqual([
      "running",
      "completed",
    ]);
    expect(timeline[1]?.props.activities.map((entry) => [entry.phase, entry.status])).toEqual([
      ["stale", "Out of date"],
      ["completed", "Done"],
    ]);
  });
});
