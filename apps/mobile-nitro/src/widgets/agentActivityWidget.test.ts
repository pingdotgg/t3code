import { EnvironmentId, ThreadId } from "@t3tools/contracts";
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
    activeCount: activities.filter((r) => r.phase === "running" || r.phase === "starting").length,
    updatedAt: "2026-12-01T10:00:00.000Z",
    activities,
  };
}

describe("agentActivityWidget", () => {
  it("builds signed-out and loading empty states without expiries", () => {
    const now = Date.parse("2026-12-01T10:00:00.000Z");
    const signedOut = buildAgentActivityWidgetPayload({ kind: "signed-out" }, now);
    expect(signedOut.props.activities).toEqual([]);
    expect(signedOut.props.subtitle).toContain("T3 Connect");
    expect(signedOut.expiries).toEqual([]);

    const loading = buildAgentActivityWidgetPayload({ kind: "loading" }, now);
    expect(loading.props.subtitle).toBe("Loading agents…");
  });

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
    expect(result.expiries).toEqual([now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS]);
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

    expect(result.expiries).toEqual([]);
  });
  it("shows statuses in the app's language instead of the relay's", () => {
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
            phase: "completed",
            status: "Fertig",
            updatedAt: "2026-12-01T10:00:00.000Z",
            deepLink: "/threads/env-1/thread-1",
          },
        ]),
      },
      now,
    );

    expect(result.props.activities[0]?.status).toBe("Done");
    expect(result.props.subtitle).toBe("Agent work completed");
  });
});
