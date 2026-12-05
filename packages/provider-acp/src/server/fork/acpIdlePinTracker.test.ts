import { describe, expect, it } from "vite-plus/test";
import type * as EffectAcpSchema from "effect-acp/compat";

import type { AcpToolCallState } from "../runtimeModel.ts";
import {
  ACP_IDLE_PIN_ENDED_CAP,
  createAcpIdlePinTracker,
  isNonTerminalTrackedIdlePinUpdate,
  observeLiveIdlePinIngressBefore,
} from "./acpIdlePinTracker.ts";

const isDaemonExecute = (toolCall: AcpToolCallState): boolean =>
  toolCall.kind === "execute" &&
  typeof toolCall.data.rawInput === "object" &&
  toolCall.data.rawInput !== null &&
  "IsDaemon" in toolCall.data.rawInput &&
  toolCall.data.rawInput.IsDaemon === true;

describe("AcpIdlePinTracker", () => {
  it("tracks daemon tools, merges existing turn context, and preserves pin across null or omitted rawInput patches", () => {
    const tracker = createAcpIdlePinTracker();

    // Initial pending call has kind: execute but no rawInput yet -> not tracked.
    const existingTurnTool: AcpToolCallState = {
      toolCallId: "d1",
      kind: "execute",
      status: "pending",
      data: { toolCallId: "d1", kind: "execute" },
    };
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: existingTurnTool,
      nowMs: 1_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.readState("s1")).toEqual({ active: false });

    // Follow-up patch carries IsDaemon: true without repeating kind -> merges with existingTurnTool.
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: {
        toolCallId: "d1",
        status: "inProgress",
        data: { toolCallId: "d1", rawInput: { IsDaemon: true, CommandLine: "vite" } },
      },
      existingTurnTool,
      nowMs: 2_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.isTracked("s1", "d1")).toBe(true);
    expect(tracker.readState("s1")).toEqual({ active: true, lastActivityAtMs: 2_000 });

    // ACP v2 rawInput: null progress patch must preserve the tracked daemon and advance lastActivityAtMs.
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: {
        toolCallId: "d1",
        status: "inProgress",
        data: { toolCallId: "d1", rawInput: null },
      },
      nowMs: 5_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.isTracked("s1", "d1")).toBe(true);
    expect(tracker.readState("s1")).toEqual({ active: true, lastActivityAtMs: 5_000 });

    // Omitted rawInput progress patch also preserves tracking and advances lastActivityAtMs.
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: {
        toolCallId: "d1",
        status: "inProgress",
        data: { toolCallId: "d1" },
      },
      nowMs: 7_500,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.readState("s1")).toEqual({ active: true, lastActivityAtMs: 7_500 });

    // Explicit non-null rawInput with IsDaemon: false drops tracking and clears activity timestamp.
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: {
        toolCallId: "d1",
        status: "inProgress",
        data: { toolCallId: "d1", rawInput: { IsDaemon: false, CommandLine: "vite" } },
      },
      nowMs: 9_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.isTracked("s1", "d1")).toBe(false);
    expect(tracker.readState("s1")).toEqual({ active: false });
  });

  it("unpins and tombstones on terminal update, preventing stale resurrection with FIFO eviction cap", () => {
    const tracker = createAcpIdlePinTracker();
    const daemonTool = (toolCallId: string): AcpToolCallState => ({
      toolCallId,
      kind: "execute",
      status: "inProgress",
      data: { toolCallId, rawInput: { IsDaemon: true } },
    });

    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: daemonTool("d1"),
      nowMs: 1_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    tracker.observeTerminal("s1", "d1");
    expect(tracker.isTracked("s1", "d1")).toBe(false);
    expect(tracker.readState("s1")).toEqual({ active: false });

    // Stale/out-of-order non-terminal update must not resurrect tombstoned d1.
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: daemonTool("d1"),
      nowMs: 2_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.isTracked("s1", "d1")).toBe(false);
    expect(tracker.readState("s1")).toEqual({ active: false });

    // Fill ended set past ACP_IDLE_PIN_ENDED_CAP to evict the oldest tombstone ("d1").
    for (let i = 0; i < ACP_IDLE_PIN_ENDED_CAP; i += 1) {
      tracker.observeTerminal("s1", `ended-${i}`);
    }
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: daemonTool("ended-0"),
      nowMs: 3_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.isTracked("s1", "ended-0")).toBe(false);

    // The oldest entry ("d1") was evicted in FIFO order.
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: daemonTool("d1"),
      nowMs: 4_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.isTracked("s1", "d1")).toBe(true);
  });

  it("dismissTracked clears and tombstones active pins while reset and session switches clear all state", () => {
    const tracker = createAcpIdlePinTracker();
    const daemonTool: AcpToolCallState = {
      toolCallId: "d1",
      kind: "execute",
      status: "inProgress",
      data: { toolCallId: "d1", rawInput: { IsDaemon: true } },
    };

    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: daemonTool,
      nowMs: 1_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.readState("s2")).toEqual({ active: false });
    expect(tracker.readState(null)).toEqual({ active: false });

    // Idle Stop dismisses tracked daemons and tombstones them so late progress cannot re-pin.
    tracker.dismissTracked();
    expect(tracker.readState("s1")).toEqual({ active: false });
    tracker.observeNonTerminal({
      sessionId: "s1",
      toolCall: daemonTool,
      nowMs: 2_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.readState("s1")).toEqual({ active: false });

    // Switching sessions clears previous tombstones and allows the new session to track.
    tracker.observeNonTerminal({
      sessionId: "s2",
      toolCall: daemonTool,
      nowMs: 3_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(tracker.readState("s2")).toEqual({ active: true, lastActivityAtMs: 3_000 });

    tracker.reset();
    expect(tracker.sessionId).toBeNull();
    expect(tracker.readState("s2")).toEqual({ active: false });
  });

  it("partitions live ingress updates and excludes only non-terminal tracked daemon progress from wakeBuffer", () => {
    const tracker = createAcpIdlePinTracker();
    const startNotification: EffectAcpSchema.SessionNotification = {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "d1",
        title: "Run vite",
        kind: "execute",
        status: "in_progress",
        rawInput: { IsDaemon: true, CommandLine: "vite" },
      },
    };
    const progressNotification: EffectAcpSchema.SessionNotification = {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "d1",
        status: "in_progress",
        rawInput: null,
      },
    };
    const cancelledNotification: EffectAcpSchema.SessionNotification = {
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "d1",
        status: "cancelled",
        rawInput: null,
      },
    };

    expect(
      observeLiveIdlePinIngressBefore({
        tracker,
        notification: startNotification,
        nowMs: 1_000,
        toolKeepsSessionAlive: isDaemonExecute,
      }),
    ).toBeUndefined();
    expect(tracker.isTracked("s1", "d1")).toBe(true);

    // Non-terminal progress update is excluded from wakeBuffer.
    expect(
      isNonTerminalTrackedIdlePinUpdate({
        tracker,
        rootSessionId: "s1",
        notification: progressNotification,
      }),
    ).toBe(true);

    // Terminal wire "cancelled" update is normalized to "failed" -> NOT excluded from wakeBuffer,
    // and returned for post-handleSessionUpdate observeTerminal.
    expect(
      isNonTerminalTrackedIdlePinUpdate({
        tracker,
        rootSessionId: "s1",
        notification: cancelledNotification,
      }),
    ).toBe(false);
    const terminalIds = observeLiveIdlePinIngressBefore({
      tracker,
      notification: cancelledNotification,
      nowMs: 2_000,
      toolKeepsSessionAlive: isDaemonExecute,
    });
    expect(terminalIds).toEqual(["d1"]);
    // Still tracked until observeTerminal runs after handleSessionUpdate.
    expect(tracker.isTracked("s1", "d1")).toBe(true);
    tracker.observeTerminal("s1", "d1");
    expect(tracker.isTracked("s1", "d1")).toBe(false);
  });
});
