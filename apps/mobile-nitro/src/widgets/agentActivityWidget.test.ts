import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";
import {
  AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
  buildAgentActivityWidgetPayload,
} from "./agentActivityWidgetTimeline.ts";

function makeAggregate(
  activities: RelayAgentActivityAggregateState["activities"],
): RelayAgentActivityAggregateState {
  return {
    title: "T3 Code",
    subtitle: "Agent activity",
    activeCount: activities.filter((r) => r.phase !== "completed" && r.phase !== "failed").length,
    updatedAt: "2026-12-01T10:00:00.000Z",
    activities,
  };
}

describe("agentActivityWidget", () => {
  it("schedules a staleness expiry when in-flight rows exist", () => {
    const now = Date.parse("2026-12-01T10:00:00.000Z");
    const result = buildAgentActivityWidgetPayload(
      {
        kind: "snapshot",
        aggregate: makeAggregate([
          {
            environmentId: EnvironmentId.make("env-1"),
            threadId: ThreadId.make("thread-1"),
            projectTitle: "t3code",
            threadTitle: "Build widgets",
            modelTitle: "Claude",
            phase: "running",
            status: "Working",
            updatedAt: "2026-12-01T10:00:00.000Z",
            deepLink: "/threads/env-1/thread-1",
          },
        ]),
      },
      now,
    );

    expect(result.props.activeCount).toBe(1);
    expect(result.props.text?.active["1"]).toBe("1 active");
    expect(result.props.staleAt).toBe(now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS);
    expect(result.expiries).toEqual([now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS]);

    const trimmed = buildAgentActivityWidgetPayload(
      { kind: "snapshot", aggregate: { ...makeAggregate([]), activeCount: 8, attentionCount: 8 } },
      now,
    );
    expect(trimmed.props.attentionCount).toBe(8);
    expect(trimmed.props.text?.needYou["8"]).toBe("8 need you");
    expect(trimmed.props.staleAt).toBe(now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS);
    expect(trimmed.expiries).toEqual(result.expiries);

    // Waiting phases do not emit heartbeats, so a freshly fetched wait keeps a future staleAt.
    const oldWaitTime = "2026-12-01T09:40:00.000Z";
    const waiting = buildAgentActivityWidgetPayload(
      {
        kind: "snapshot",
        aggregate: {
          ...makeAggregate([
            {
              environmentId: EnvironmentId.make("env-1"),
              threadId: ThreadId.make("thread-wait"),
              projectTitle: "t3code",
              threadTitle: "Approve command",
              modelTitle: "Claude",
              phase: "waiting_for_approval",
              status: "Approval",
              updatedAt: oldWaitTime,
              deepLink: "/threads/env-1/thread-wait",
            },
          ]),
          updatedAt: oldWaitTime,
        },
      },
      now,
    );
    expect(waiting.props.attentionCount).toBe(1);
    expect(waiting.props.staleAt).toBe(now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS);
    expect(waiting.expiries).toEqual([now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS]);
  });

  it("omits staleness expiry when all rows are terminal", () => {
    const now = Date.parse("2026-12-01T10:00:00.000Z");
    const result = buildAgentActivityWidgetPayload(
      {
        kind: "snapshot",
        aggregate: makeAggregate([
          {
            environmentId: EnvironmentId.make("env-1"),
            threadId: ThreadId.make("thread-1"),
            projectTitle: "t3code",
            threadTitle: "Shipped",
            modelTitle: "Claude",
            phase: "completed",
            status: "Done",
            updatedAt: "2026-12-01T10:00:00.000Z",
            deepLink: "/threads/env-1/thread-1",
          },
        ]),
      },
      now,
    );

    expect(result.props.staleAt).toBeUndefined();
    expect(result.expiries).toEqual([]);
  });
});
