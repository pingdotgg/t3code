// @effect-diagnostics globalTimers:off - The prewarm debounce scheduler runs in UI clients outside an Effect runtime.
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { PROVIDER_SESSION_DEFAULT_IDLE_TIMEOUT_MS } from "@t3tools/shared/orchestrationTiming";
import type { AtomRegistry } from "effect/reactivity";

import { runAtomCommand, type AtomCommand } from "./runtime.ts";

export const COMPOSER_PREWARM_DELAY_MS = 1_500;
export const COMPOSER_PREWARM_WARMED_COOLDOWN_MS = PROVIDER_SESSION_DEFAULT_IDLE_TIMEOUT_MS;
export const COMPOSER_PREWARM_FAILURE_BACKOFF_MS = 10_000;

export interface ComposerSessionPrewarmTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly key: string;
}

export interface ComposerSessionPrewarmSyncInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly latestRunId: RunId | null;
  readonly eligible: boolean;
}

export type ComposerSessionPrewarmState =
  | {
      readonly phase: "idle";
      readonly key: string | null;
      readonly nextAttemptId: number;
    }
  | {
      readonly phase: "pending";
      readonly key: string;
      readonly attemptId: number;
      readonly stage: "debouncing" | "requesting";
      readonly priorFailures: number;
    }
  | {
      readonly phase: "warmed";
      readonly key: string;
      readonly cooldownUntilMs: number;
      readonly nextAttemptId: number;
    }
  | {
      readonly phase: "failed";
      readonly key: string;
      readonly retryAfterMs: number;
      readonly failureCount: number;
      readonly nextAttemptId: number;
    };

export type ComposerSessionPrewarmEvent =
  | {
      readonly type: "sync";
      readonly key: string | null;
      readonly enabled: boolean;
    }
  | {
      readonly type: "typing";
      readonly target: ComposerSessionPrewarmTarget | null;
      readonly hasText: boolean;
      readonly nowMs: number;
    }
  | {
      readonly type: "timer-fired";
      readonly attemptId: number;
      readonly target: ComposerSessionPrewarmTarget;
    }
  | {
      readonly type: "settled";
      readonly attemptId: number;
      readonly warmed: boolean;
      readonly nowMs: number;
    }
  | { readonly type: "cancel" };

export type ComposerSessionPrewarmEffect =
  | { readonly type: "clear-timer" }
  | {
      readonly type: "schedule-timer";
      readonly attemptId: number;
      readonly target: ComposerSessionPrewarmTarget;
      readonly delayMs: number;
    }
  | {
      readonly type: "request-prewarm";
      readonly attemptId: number;
      readonly target: ComposerSessionPrewarmTarget;
    };

const INITIAL_COMPOSER_SESSION_PREWARM_STATE: ComposerSessionPrewarmState = {
  phase: "idle",
  key: null,
  nextAttemptId: 1,
};

function composerSessionPrewarmKey(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly latestRunId: RunId | null;
}): string | null {
  return input.threadId !== null && input.latestRunId !== null
    ? `${input.environmentId}\u0000${input.threadId}\u0000${input.latestRunId}`
    : null;
}

function nextAttemptIdOf(state: ComposerSessionPrewarmState): number {
  return state.phase === "pending" ? state.attemptId + 1 : state.nextAttemptId;
}

function transitionComposerSessionPrewarm(
  state: ComposerSessionPrewarmState,
  event: ComposerSessionPrewarmEvent,
): {
  readonly state: ComposerSessionPrewarmState;
  readonly effects: ReadonlyArray<ComposerSessionPrewarmEffect>;
} {
  switch (event.type) {
    case "sync": {
      if (!event.enabled || event.key === null) {
        if (state.phase === "pending") {
          return {
            state: { phase: "idle", key: event.key, nextAttemptId: state.attemptId + 1 },
            effects: [{ type: "clear-timer" }],
          };
        }
        if (state.key !== event.key) {
          return {
            state: { phase: "idle", key: event.key, nextAttemptId: nextAttemptIdOf(state) },
            effects: [],
          };
        }
        return { state, effects: [] };
      }
      if (state.key !== event.key) {
        return {
          state: { phase: "idle", key: event.key, nextAttemptId: nextAttemptIdOf(state) },
          effects: state.phase === "pending" ? [{ type: "clear-timer" }] : [],
        };
      }
      return { state, effects: [] };
    }
    case "typing": {
      if (event.target === null || !event.hasText) {
        if (state.phase === "pending") {
          return {
            state: {
              phase: "idle",
              key: event.target?.key ?? state.key,
              nextAttemptId: state.attemptId + 1,
            },
            effects: [{ type: "clear-timer" }],
          };
        }
        return { state, effects: [] };
      }
      if (state.key === event.target.key) {
        if (state.phase === "pending") {
          return { state, effects: [] };
        }
        if (state.phase === "warmed" && event.nowMs < state.cooldownUntilMs) {
          return { state, effects: [] };
        }
        if (state.phase === "failed" && event.nowMs < state.retryAfterMs) {
          return { state, effects: [] };
        }
      }
      const priorFailures =
        state.key === event.target.key && state.phase === "failed" ? state.failureCount : 0;
      const attemptId = nextAttemptIdOf(state);
      const effects: Array<ComposerSessionPrewarmEffect> =
        state.phase === "pending" ? [{ type: "clear-timer" }] : [];
      effects.push({
        type: "schedule-timer",
        attemptId,
        target: event.target,
        delayMs: COMPOSER_PREWARM_DELAY_MS,
      });
      return {
        state: {
          phase: "pending",
          key: event.target.key,
          attemptId,
          stage: "debouncing",
          priorFailures,
        },
        effects,
      };
    }
    case "timer-fired": {
      if (
        state.phase !== "pending" ||
        state.stage !== "debouncing" ||
        state.attemptId !== event.attemptId ||
        state.key !== event.target.key
      ) {
        return { state, effects: [] };
      }
      return {
        state: {
          phase: "pending",
          key: state.key,
          attemptId: state.attemptId,
          stage: "requesting",
          priorFailures: state.priorFailures,
        },
        effects: [{ type: "request-prewarm", attemptId: state.attemptId, target: event.target }],
      };
    }
    case "settled": {
      if (
        state.phase !== "pending" ||
        state.stage !== "requesting" ||
        state.attemptId !== event.attemptId
      ) {
        return { state, effects: [] };
      }
      if (event.warmed) {
        return {
          state: {
            phase: "warmed",
            key: state.key,
            cooldownUntilMs: event.nowMs + COMPOSER_PREWARM_WARMED_COOLDOWN_MS,
            nextAttemptId: state.attemptId + 1,
          },
          effects: [],
        };
      }
      const failureCount = state.priorFailures + 1;
      const backoffMs = Math.min(
        COMPOSER_PREWARM_WARMED_COOLDOWN_MS,
        COMPOSER_PREWARM_FAILURE_BACKOFF_MS * 2 ** (failureCount - 1),
      );
      return {
        state: {
          phase: "failed",
          key: state.key,
          retryAfterMs: event.nowMs + backoffMs,
          failureCount,
          nextAttemptId: state.attemptId + 1,
        },
        effects: [],
      };
    }
    case "cancel": {
      if (state.phase === "pending") {
        return {
          state: { phase: "idle", key: state.key, nextAttemptId: state.attemptId + 1 },
          effects: [{ type: "clear-timer" }],
        };
      }
      return { state, effects: [] };
    }
  }
}

export interface ComposerSessionPrewarmScheduler {
  readonly sync: (input: ComposerSessionPrewarmSyncInput) => void;
  readonly onTypingChange: (text: string, input?: ComposerSessionPrewarmSyncInput) => void;
  readonly cancel: () => void;
  readonly dispose: () => void;
  readonly getState: () => ComposerSessionPrewarmState;
}

function resolveTarget(input: ComposerSessionPrewarmSyncInput): {
  readonly key: string | null;
  readonly target: ComposerSessionPrewarmTarget | null;
} {
  const key = composerSessionPrewarmKey(input);
  const target =
    input.eligible && input.threadId !== null && key !== null
      ? { environmentId: input.environmentId, threadId: input.threadId, key }
      : null;
  return { key, target };
}

export function createComposerSessionPrewarmScheduler(options: {
  readonly requestPrewarm: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Promise<boolean>;
  readonly now?: () => number;
  readonly scheduleTimeout?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearScheduledTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
}): ComposerSessionPrewarmScheduler {
  const now = options.now ?? Date.now;
  const scheduleTimeout =
    options.scheduleTimeout ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearScheduledTimeout = options.clearScheduledTimeout ?? ((timer) => clearTimeout(timer));

  let state: ComposerSessionPrewarmState = INITIAL_COMPOSER_SESSION_PREWARM_STATE;
  let currentTarget: ComposerSessionPrewarmTarget | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const dispatch = (event: ComposerSessionPrewarmEvent): void => {
    const next = transitionComposerSessionPrewarm(state, event);
    state = next.state;
    for (const effect of next.effects) {
      switch (effect.type) {
        case "clear-timer": {
          if (timer !== null) {
            clearScheduledTimeout(timer);
            timer = null;
          }
          break;
        }
        case "schedule-timer": {
          if (timer !== null) {
            clearScheduledTimeout(timer);
            timer = null;
          }
          timer = scheduleTimeout(() => {
            timer = null;
            dispatch({
              type: "timer-fired",
              attemptId: effect.attemptId,
              target: effect.target,
            });
          }, effect.delayMs);
          break;
        }
        case "request-prewarm": {
          let request: Promise<boolean>;
          try {
            request = Promise.resolve(
              options.requestPrewarm({
                environmentId: effect.target.environmentId,
                threadId: effect.target.threadId,
              }),
            );
          } catch {
            request = Promise.resolve(false);
          }
          void request.then(
            (warmed) => {
              dispatch({
                type: "settled",
                attemptId: effect.attemptId,
                warmed: warmed === true,
                nowMs: now(),
              });
            },
            () => {
              dispatch({
                type: "settled",
                attemptId: effect.attemptId,
                warmed: false,
                nowMs: now(),
              });
            },
          );
          break;
        }
      }
    }
  };

  const sync = (input: ComposerSessionPrewarmSyncInput): void => {
    const resolved = resolveTarget(input);
    currentTarget = resolved.target;
    dispatch({ type: "sync", key: resolved.key, enabled: resolved.target !== null });
  };

  return {
    sync,
    onTypingChange: (text, input) => {
      if (input !== undefined) {
        sync(input);
      }
      dispatch({
        type: "typing",
        target: currentTarget,
        hasText: text.trim().length > 0,
        nowMs: now(),
      });
    },
    cancel: () => {
      dispatch({ type: "cancel" });
    },
    dispose: () => {
      currentTarget = null;
      dispatch({ type: "sync", key: null, enabled: false });
    },
    getState: () => state,
  };
}

export function createAtomComposerSessionPrewarmScheduler(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly command: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: { readonly threadId: ThreadId } },
    { readonly warmed: boolean },
    unknown
  >;
}): ComposerSessionPrewarmScheduler {
  return createComposerSessionPrewarmScheduler({
    requestPrewarm: ({ environmentId, threadId }) =>
      runAtomCommand(
        options.registry,
        options.command,
        { environmentId, input: { threadId } },
        { reportFailure: false, reportDefect: false },
      ).then((result) => result._tag === "Success" && result.value.warmed === true),
  });
}
