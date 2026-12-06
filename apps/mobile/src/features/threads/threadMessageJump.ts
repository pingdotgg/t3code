import type { MessageId } from "@t3tools/contracts";
import type { LatestResponseStart } from "@t3tools/client-runtime/work-log/thread-feed";

// A palette message result opens its thread at that message. The thread
// screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. A request whose thread
// never showed lapses, so a later plain open does not jump, as on web.
const PENDING_JUMP_MS = 30_000;

export interface PendingThreadMessageJump {
  readonly threadKey: string;
  readonly messageId: MessageId;
  readonly token: number;
  readonly at: number;
}

let nextToken = 0;
let pending: PendingThreadMessageJump | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function currentThreadMessageJumpToken(): number {
  return nextToken;
}

export function requestThreadMessageJump(threadKey: string, messageId: MessageId): number {
  nextToken += 1;
  pending = { threadKey, messageId, token: nextToken, at: Date.now() };
  notify();
  return nextToken;
}

/** The active jump request for this thread, if one is still live. */
export function pendingThreadMessageJump(threadKey: string): PendingThreadMessageJump | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending
    : null;
}

export function finishThreadMessageJump(threadKey: string, expectedToken?: number): void {
  if (pending?.threadKey !== threadKey) return;
  if (expectedToken !== undefined && pending.token !== expectedToken) return;
  pending = null;
  notify();
}

export function subscribeThreadMessageJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Each `loadEarlierHistory` call can auto-continue up to 16 pages, so cap total
// invocations per response-start tap and fall back to the earliest loaded reply.
export const RESPONSE_START_HISTORY_LOAD_LIMIT = 3;
export const RESPONSE_START_ACTIVE_WAIT_LIMIT = 3;
export const RESPONSE_START_ACTIVE_WAIT_TIMEOUT_MS = 10_000;

export type ResponseStartLookupCancelReason =
  | "superseded"
  | "send"
  | "scroll-to-end"
  | "user-scroll"
  | "unmount";

export type ResponseStartLookupState =
  | { readonly phase: "idle"; readonly lastAttemptId: number }
  | {
      readonly phase: "waiting-active-history";
      readonly attemptId: number;
      readonly startJumpToken: number;
      readonly loadsCompleted: number;
      readonly activeWaitCount: number;
    }
  | {
      readonly phase: "loading-history";
      readonly attemptId: number;
      readonly startJumpToken: number;
      readonly loadsCompleted: number;
      readonly activeWaitCount: number;
      readonly gapSeamItemId: string | null;
      readonly fallbackMessageId: MessageId | null;
    }
  | {
      readonly phase: "landed";
      readonly lastAttemptId: number;
      readonly messageId: MessageId;
    }
  | {
      readonly phase: "cancelled";
      readonly lastAttemptId: number;
      readonly reason: ResponseStartLookupCancelReason;
    }
  | {
      readonly phase: "failed";
      readonly lastAttemptId: number;
      readonly reason: "none" | "timeout" | "load-failed" | "limit-reached";
    };

export type ResponseStartLookupEvent =
  | {
      readonly type: "start";
      readonly startJumpToken: number;
      readonly resolution: LatestResponseStart;
      readonly historyLoading: boolean;
    }
  | {
      readonly type: "resolved";
      readonly attemptId: number;
      readonly currentJumpToken: number;
      readonly resolution: LatestResponseStart;
      readonly historyLoading: boolean;
    }
  | {
      readonly type: "load-finished";
      readonly attemptId: number;
      readonly currentJumpToken: number;
      readonly outcome: "loaded" | "busy" | "failed";
      readonly resolution: LatestResponseStart;
      readonly historyLoading: boolean;
    }
  | {
      readonly type: "active-wait-timeout";
      readonly attemptId: number;
    }
  | {
      readonly type: "cancel";
      readonly reason: ResponseStartLookupCancelReason;
      readonly onlyAttemptId?: number;
    };

export type ResponseStartLookupEffect =
  | { readonly kind: "none" }
  | { readonly kind: "jump"; readonly messageId: MessageId }
  | { readonly kind: "wait-active-history"; readonly attemptId: number }
  | {
      readonly kind: "load-history";
      readonly attemptId: number;
      readonly gapSeamItemId: string | null;
    }
  | { readonly kind: "abort" };

export const INITIAL_RESPONSE_START_LOOKUP_STATE: ResponseStartLookupState = {
  phase: "idle",
  lastAttemptId: 0,
};

export function isResponseStartLookupActive(
  state: ResponseStartLookupState,
): state is Extract<
  ResponseStartLookupState,
  { readonly phase: "waiting-active-history" | "loading-history" }
> {
  return state.phase === "waiting-active-history" || state.phase === "loading-history";
}

export function activeResponseStartAttemptId(state: ResponseStartLookupState): number | null {
  return isResponseStartLookupActive(state) ? state.attemptId : null;
}

function resolveNextStep(params: {
  readonly attemptId: number;
  readonly startJumpToken: number;
  readonly loadsCompleted: number;
  readonly activeWaitCount: number;
  readonly resolution: LatestResponseStart;
  readonly historyLoading: boolean;
}): {
  readonly state: ResponseStartLookupState;
  readonly effect: ResponseStartLookupEffect;
} {
  const { attemptId, startJumpToken, loadsCompleted, activeWaitCount, resolution, historyLoading } =
    params;
  if (resolution.kind === "ready") {
    return {
      state: { phase: "landed", lastAttemptId: attemptId, messageId: resolution.messageId },
      effect: { kind: "jump", messageId: resolution.messageId },
    };
  }
  if (resolution.kind === "none") {
    return {
      state: { phase: "failed", lastAttemptId: attemptId, reason: "none" },
      effect: { kind: "none" },
    };
  }
  if (historyLoading) {
    if (activeWaitCount >= RESPONSE_START_ACTIVE_WAIT_LIMIT) {
      return resolution.fallbackMessageId !== null
        ? {
            state: {
              phase: "landed",
              lastAttemptId: attemptId,
              messageId: resolution.fallbackMessageId,
            },
            effect: { kind: "jump", messageId: resolution.fallbackMessageId },
          }
        : {
            state: { phase: "failed", lastAttemptId: attemptId, reason: "limit-reached" },
            effect: { kind: "none" },
          };
    }
    return {
      state: {
        phase: "waiting-active-history",
        attemptId,
        startJumpToken,
        loadsCompleted,
        activeWaitCount: activeWaitCount + 1,
      },
      effect: { kind: "wait-active-history", attemptId },
    };
  }
  if (loadsCompleted >= RESPONSE_START_HISTORY_LOAD_LIMIT) {
    return resolution.fallbackMessageId !== null
      ? {
          state: {
            phase: "landed",
            lastAttemptId: attemptId,
            messageId: resolution.fallbackMessageId,
          },
          effect: { kind: "jump", messageId: resolution.fallbackMessageId },
        }
      : {
          state: { phase: "failed", lastAttemptId: attemptId, reason: "limit-reached" },
          effect: { kind: "none" },
        };
  }
  return {
    state: {
      phase: "loading-history",
      attemptId,
      startJumpToken,
      loadsCompleted,
      activeWaitCount,
      gapSeamItemId: resolution.gapSeamItemId,
      fallbackMessageId: resolution.fallbackMessageId,
    },
    effect: { kind: "load-history", attemptId, gapSeamItemId: resolution.gapSeamItemId },
  };
}

export function transitionResponseStartLookup(
  state: ResponseStartLookupState,
  event: ResponseStartLookupEvent,
): {
  readonly state: ResponseStartLookupState;
  readonly effect: ResponseStartLookupEffect;
} {
  switch (event.type) {
    case "start": {
      if (isResponseStartLookupActive(state)) {
        return { state, effect: { kind: "none" } };
      }
      const attemptId = state.lastAttemptId + 1;
      return resolveNextStep({
        attemptId,
        startJumpToken: event.startJumpToken,
        loadsCompleted: 0,
        activeWaitCount: 0,
        resolution: event.resolution,
        historyLoading: event.historyLoading,
      });
    }
    case "resolved": {
      if (state.phase !== "waiting-active-history" || event.attemptId !== state.attemptId) {
        return { state, effect: { kind: "none" } };
      }
      if (event.currentJumpToken !== state.startJumpToken) {
        return {
          state: { phase: "cancelled", lastAttemptId: state.attemptId, reason: "superseded" },
          effect: { kind: "none" },
        };
      }
      return resolveNextStep({
        attemptId: state.attemptId,
        startJumpToken: state.startJumpToken,
        loadsCompleted: state.loadsCompleted,
        activeWaitCount: state.activeWaitCount,
        resolution: event.resolution,
        historyLoading: event.historyLoading,
      });
    }
    case "load-finished": {
      if (state.phase !== "loading-history" || event.attemptId !== state.attemptId) {
        return { state, effect: { kind: "none" } };
      }
      if (event.currentJumpToken !== state.startJumpToken) {
        return {
          state: { phase: "cancelled", lastAttemptId: state.attemptId, reason: "superseded" },
          effect: { kind: "none" },
        };
      }
      if (event.outcome === "busy") {
        return resolveNextStep({
          attemptId: state.attemptId,
          startJumpToken: state.startJumpToken,
          loadsCompleted: state.loadsCompleted,
          activeWaitCount: state.activeWaitCount,
          resolution: event.resolution,
          historyLoading: true,
        });
      }
      if (event.outcome === "failed") {
        if (event.resolution.kind === "ready") {
          return {
            state: {
              phase: "landed",
              lastAttemptId: state.attemptId,
              messageId: event.resolution.messageId,
            },
            effect: { kind: "jump", messageId: event.resolution.messageId },
          };
        }
        const fallback =
          event.resolution.kind === "load-history"
            ? (event.resolution.fallbackMessageId ?? state.fallbackMessageId)
            : state.fallbackMessageId;
        if (fallback !== null) {
          return {
            state: { phase: "landed", lastAttemptId: state.attemptId, messageId: fallback },
            effect: { kind: "jump", messageId: fallback },
          };
        }
        return {
          state: { phase: "failed", lastAttemptId: state.attemptId, reason: "load-failed" },
          effect: { kind: "none" },
        };
      }
      return resolveNextStep({
        attemptId: state.attemptId,
        startJumpToken: state.startJumpToken,
        loadsCompleted: state.loadsCompleted + 1,
        activeWaitCount: state.activeWaitCount,
        resolution: event.resolution,
        historyLoading: event.historyLoading,
      });
    }
    case "active-wait-timeout": {
      if (state.phase !== "waiting-active-history" || event.attemptId !== state.attemptId) {
        return { state, effect: { kind: "none" } };
      }
      return {
        state: { phase: "failed", lastAttemptId: state.attemptId, reason: "timeout" },
        effect: { kind: "abort" },
      };
    }
    case "cancel": {
      if (!isResponseStartLookupActive(state)) {
        return { state, effect: { kind: "none" } };
      }
      if (event.onlyAttemptId !== undefined && state.attemptId !== event.onlyAttemptId) {
        return { state, effect: { kind: "none" } };
      }
      return {
        state: { phase: "cancelled", lastAttemptId: state.attemptId, reason: event.reason },
        effect: { kind: "abort" },
      };
    }
  }
}

export interface ResponseStartLookupAttemptDeps {
  readonly isHistoryLoading: () => boolean;
  readonly subscribeHistoryLoading: (onSettled: () => void) => () => void;
  readonly resolve: () => LatestResponseStart;
  readonly loadHistory: (
    gapSeamItemId: string | null,
    signal: AbortSignal,
  ) => Promise<"loaded" | "busy" | "failed">;
  readonly activeWaitTimeoutMs?: number;
}

export interface ResponseStartLookupDriver {
  readonly getState: () => ResponseStartLookupState;
  readonly activeAttemptId: () => number | null;
  readonly start: (deps: ResponseStartLookupAttemptDeps) => void;
  readonly cancel: (reason: ResponseStartLookupCancelReason, onlyAttemptId?: number) => void;
}

export function createResponseStartLookupDriver(threadKey: string): ResponseStartLookupDriver {
  let state: ResponseStartLookupState = INITIAL_RESPONSE_START_LOOKUP_STATE;
  let activeController: AbortController | null = null;
  let activeWaitCleanup: (() => void) | null = null;
  let stopJumpWatch: (() => void) | null = null;
  let watchedAttemptId: number | null = null;

  const clearWait = () => {
    if (activeWaitCleanup !== null) {
      const stop = activeWaitCleanup;
      activeWaitCleanup = null;
      stop();
    }
  };

  const clearLoad = () => {
    if (activeController !== null) {
      const controller = activeController;
      activeController = null;
      controller.abort();
    }
  };

  const clearJumpWatch = () => {
    if (stopJumpWatch !== null) {
      const stop = stopJumpWatch;
      stopJumpWatch = null;
      watchedAttemptId = null;
      stop();
    }
  };

  const cleanup = () => {
    clearWait();
    clearLoad();
    clearJumpWatch();
  };

  const ensureJumpWatch = (attemptId: number, startJumpToken: number) => {
    if (watchedAttemptId === attemptId && stopJumpWatch !== null) return;
    clearJumpWatch();
    watchedAttemptId = attemptId;
    stopJumpWatch = subscribeThreadMessageJump(() => {
      if (currentThreadMessageJumpToken() !== startJumpToken) {
        dispatch({ type: "cancel", reason: "superseded", onlyAttemptId: attemptId }, null);
      }
    });
  };

  const runEffect = (
    effect: ResponseStartLookupEffect,
    deps: ResponseStartLookupAttemptDeps | null,
  ) => {
    switch (effect.kind) {
      case "none":
        if (!isResponseStartLookupActive(state)) cleanup();
        return;
      case "abort":
        cleanup();
        return;
      case "jump":
        cleanup();
        requestThreadMessageJump(threadKey, effect.messageId);
        return;
      case "wait-active-history": {
        if (deps === null || state.phase !== "waiting-active-history") return;
        clearLoad();
        clearWait();
        ensureJumpWatch(effect.attemptId, state.startJumpToken);
        let settled = false;
        let unsubscribe: (() => void) | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const stopWait = () => {
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (unsubscribe !== null) {
            const stop = unsubscribe;
            unsubscribe = null;
            stop();
          }
          if (activeWaitCleanup === stopWait) activeWaitCleanup = null;
        };
        const onSettled = () => {
          if (settled || deps.isHistoryLoading()) return;
          stopWait();
          dispatch(
            {
              type: "resolved",
              attemptId: effect.attemptId,
              currentJumpToken: currentThreadMessageJumpToken(),
              resolution: deps.resolve(),
              historyLoading: deps.isHistoryLoading(),
            },
            deps,
          );
        };
        activeWaitCleanup = stopWait;
        const stop = deps.subscribeHistoryLoading(onSettled);
        if (settled) {
          stop();
          return;
        }
        unsubscribe = stop;
        if (!deps.isHistoryLoading()) {
          onSettled();
          return;
        }
        timer = setTimeout(() => {
          if (settled) return;
          stopWait();
          dispatch({ type: "active-wait-timeout", attemptId: effect.attemptId }, deps);
        }, deps.activeWaitTimeoutMs ?? RESPONSE_START_ACTIVE_WAIT_TIMEOUT_MS);
        return;
      }
      case "load-history": {
        if (deps === null || state.phase !== "loading-history") return;
        clearWait();
        clearLoad();
        ensureJumpWatch(effect.attemptId, state.startJumpToken);
        const controller = new AbortController();
        activeController = controller;
        void deps
          .loadHistory(effect.gapSeamItemId, controller.signal)
          .then(
            (outcome) => outcome,
            () => "failed" as const,
          )
          .then((outcome) => {
            if (activeController === controller) activeController = null;
            if (controller.signal.aborted) return;
            dispatch(
              {
                type: "load-finished",
                attemptId: effect.attemptId,
                currentJumpToken: currentThreadMessageJumpToken(),
                outcome,
                resolution: deps.resolve(),
                historyLoading: deps.isHistoryLoading(),
              },
              deps,
            );
          });
        return;
      }
    }
  };

  const dispatch = (
    event: ResponseStartLookupEvent,
    deps: ResponseStartLookupAttemptDeps | null,
  ) => {
    const next = transitionResponseStartLookup(state, event);
    state = next.state;
    runEffect(next.effect, deps);
  };

  return {
    getState: () => state,
    activeAttemptId: () => activeResponseStartAttemptId(state),
    start: (deps) => {
      if (isResponseStartLookupActive(state)) return;
      dispatch(
        {
          type: "start",
          startJumpToken: currentThreadMessageJumpToken(),
          resolution: deps.resolve(),
          historyLoading: deps.isHistoryLoading(),
        },
        deps,
      );
    },
    cancel: (reason, onlyAttemptId) => {
      dispatch(
        { type: "cancel", reason, ...(onlyAttemptId === undefined ? {} : { onlyAttemptId }) },
        null,
      );
    },
  };
}
