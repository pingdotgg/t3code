import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "../runtimeModel.ts";

export const ACP_IDLE_PIN_ENDED_CAP = 128;

export function isTerminalAcpToolStatus(status: AcpToolCallState["status"]): boolean {
  return status === "completed" || status === "failed";
}

export interface AcpIdlePinNonTerminalInput {
  readonly sessionId: string;
  readonly toolCall: AcpToolCallState;
  readonly existingTurnTool?: AcpToolCallState | undefined;
  readonly nowMs: number;
  readonly normalizeToolCall?: ((toolCall: AcpToolCallState) => AcpToolCallState) | undefined;
  readonly toolKeepsSessionAlive: (toolCall: AcpToolCallState) => boolean;
}

export interface AcpIdlePinTracker {
  readonly sessionId: string | null;
  observeNonTerminal(input: AcpIdlePinNonTerminalInput): void;
  observeTerminal(sessionId: string, toolCallId: string): void;
  isTracked(sessionId: string | null, toolCallId: string): boolean;
  dismissTracked(): void;
  reset(): void;
  readState(activeSessionId: string | null): ProviderAdapter.ProviderAdapterV2IdlePinState;
}

export function createAcpIdlePinTracker(): AcpIdlePinTracker {
  let currentSessionId: string | null = null;
  const tracked = new Map<string, AcpToolCallState>();
  const ended = new Set<string>();
  let lastActivityAtMs: number | null = null;

  const syncSession = (sessionId: string): void => {
    if (currentSessionId === sessionId) return;
    currentSessionId = sessionId;
    tracked.clear();
    ended.clear();
    lastActivityAtMs = null;
  };

  const recordEnded = (toolCallId: string): void => {
    if (ended.has(toolCallId)) return;
    ended.add(toolCallId);
    while (ended.size > ACP_IDLE_PIN_ENDED_CAP) {
      const oldest = ended.values().next().value;
      if (oldest === undefined) break;
      ended.delete(oldest);
    }
  };

  return {
    get sessionId() {
      return currentSessionId;
    },

    observeNonTerminal(input) {
      syncSession(input.sessionId);
      const { toolCallId } = input.toolCall;
      if (ended.has(toolCallId)) return;

      const existing = tracked.get(toolCallId);
      if (existing !== undefined) {
        const incomingRawInput = input.toolCall.data.rawInput;
        if (incomingRawInput === undefined || incomingRawInput === null) {
          lastActivityAtMs = input.nowMs;
          return;
        }
        const merged = mergeToolCallState(existing, input.toolCall);
        const normalized = input.normalizeToolCall?.(merged) ?? merged;
        if (input.toolKeepsSessionAlive(normalized)) {
          tracked.set(toolCallId, normalized);
          lastActivityAtMs = input.nowMs;
        } else {
          tracked.delete(toolCallId);
          if (tracked.size === 0) {
            lastActivityAtMs = null;
          }
        }
        return;
      }

      const merged = mergeToolCallState(input.existingTurnTool, input.toolCall);
      const normalized = input.normalizeToolCall?.(merged) ?? merged;
      if (input.toolKeepsSessionAlive(normalized)) {
        tracked.set(toolCallId, normalized);
        lastActivityAtMs = input.nowMs;
      }
    },

    observeTerminal(sessionId, toolCallId) {
      syncSession(sessionId);
      tracked.delete(toolCallId);
      recordEnded(toolCallId);
      if (tracked.size === 0) {
        lastActivityAtMs = null;
      }
    },

    isTracked(sessionId, toolCallId) {
      return sessionId !== null && currentSessionId === sessionId && tracked.has(toolCallId);
    },

    dismissTracked() {
      for (const toolCallId of tracked.keys()) {
        recordEnded(toolCallId);
      }
      tracked.clear();
      lastActivityAtMs = null;
    },

    reset() {
      currentSessionId = null;
      tracked.clear();
      ended.clear();
      lastActivityAtMs = null;
    },

    readState(activeSessionId) {
      if (activeSessionId === null || currentSessionId !== activeSessionId || tracked.size === 0) {
        return { active: false };
      }
      return lastActivityAtMs === null ? { active: true } : { active: true, lastActivityAtMs };
    },
  };
}

export function isNonTerminalTrackedIdlePinUpdate(input: {
  readonly tracker: AcpIdlePinTracker;
  readonly rootSessionId: string;
  readonly notification: EffectAcpSchema.SessionNotification;
  readonly normalizeToolCall?: ((toolCall: AcpToolCallState) => AcpToolCallState) | undefined;
}): boolean {
  const { update } = input.notification;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return false;
  }
  if (!input.tracker.isTracked(input.rootSessionId, update.toolCallId.trim())) {
    return false;
  }
  return !parseSessionUpdateEvent(input.notification).events.some((event) => {
    if (event._tag !== "ToolCallUpdated") return false;
    const toolCall = input.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
    return isTerminalAcpToolStatus(toolCall.status);
  });
}

export function observeLiveIdlePinIngressBefore(input: {
  readonly tracker: AcpIdlePinTracker;
  readonly notification: EffectAcpSchema.SessionNotification;
  readonly existingTools?: ReadonlyMap<string, AcpToolCallState> | undefined;
  readonly nowMs: number;
  readonly normalizeToolCall?: ((toolCall: AcpToolCallState) => AcpToolCallState) | undefined;
  readonly toolKeepsSessionAlive: (toolCall: AcpToolCallState) => boolean;
}): ReadonlyArray<string> | undefined {
  const { update } = input.notification;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return undefined;
  }
  let terminalIds: Array<string> | undefined;
  for (const event of parseSessionUpdateEvent(input.notification).events) {
    if (event._tag !== "ToolCallUpdated") continue;
    const normalizedForStatus = input.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
    if (isTerminalAcpToolStatus(normalizedForStatus.status)) {
      terminalIds ??= [];
      terminalIds.push(event.toolCall.toolCallId);
      continue;
    }
    input.tracker.observeNonTerminal({
      sessionId: input.notification.sessionId,
      toolCall: event.toolCall,
      existingTurnTool: input.existingTools?.get(event.toolCall.toolCallId),
      nowMs: input.nowMs,
      normalizeToolCall: input.normalizeToolCall,
      toolKeepsSessionAlive: input.toolKeepsSessionAlive,
    });
  }
  return terminalIds;
}
