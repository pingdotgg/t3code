import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  COMPOSER_TYPING_IDLE_MS,
  createComposerTypingGuardState,
  updateComposerTypingGuard,
} from "./composerTypingGuard";

const EMPTY_HELD_REQUEST_IDS = new Set<string>();

function sameHeldSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const id of left) {
    if (!right.has(id)) return false;
  }
  return true;
}

export function useComposerTypingGuard(scope: string, requestIds: readonly string[]) {
  const requestsKey = requestIds.length === 0 ? "" : requestIds.join("\u0000");
  const guardRef = useRef<{
    scope: string;
    requestsKey: string;
    state: ReturnType<typeof createComposerTypingGuardState>;
  } | null>(null);
  const idleTimeoutRef = useRef<number | null>(null);
  const [heldState, setHeldState] = useState<{
    readonly scope: string;
    readonly held: Set<string>;
  }>(() => ({ scope, held: EMPTY_HELD_REQUEST_IDS }));

  const clearIdleTimer = useStableCallback(() => {
    if (idleTimeoutRef.current !== null) {
      window.clearTimeout(idleTimeoutRef.current);
      idleTimeoutRef.current = null;
    }
  });

  const publishHeld = useStableCallback((targetScope: string, held: Set<string>) => {
    setHeldState((current) => {
      const currentHeld = current.scope === targetScope ? current.held : EMPTY_HELD_REQUEST_IDS;
      if (current.scope === targetScope && sameHeldSet(currentHeld, held)) return current;
      if (held.size === 0 && current.held.size === 0) return current;
      return { scope: targetScope, held: held.size === 0 ? EMPTY_HELD_REQUEST_IDS : held };
    });
  });

  const scheduleIdleRelease = useStableCallback((targetScope: string, lastTypedAt: number) => {
    clearIdleTimer();
    idleTimeoutRef.current = window.setTimeout(
      () => {
        idleTimeoutRef.current = null;
        const current = guardRef.current;
        if (!current || current.scope !== targetScope || current.state.held.size === 0) return;
        current.state = updateComposerTypingGuard(current.state, { type: "idle" });
        publishHeld(targetScope, current.state.held);
      },
      Math.max(0, lastTypedAt + COMPOSER_TYPING_IDLE_MS - Date.now()),
    );
  });

  const ensureGuard = useStableCallback(() => {
    let current = guardRef.current;
    if (current === null) {
      current = {
        scope,
        requestsKey,
        state: updateComposerTypingGuard(createComposerTypingGuardState(), {
          type: "requests",
          requestIds,
          now: Date.now(),
        }),
      };
      guardRef.current = current;
    }
    return current;
  });

  const syncRequests = useEffectEvent((nextScope: string, nextRequestsKey: string) => {
    const previous = guardRef.current;
    if (
      previous !== null &&
      previous.scope === nextScope &&
      previous.requestsKey === nextRequestsKey
    ) {
      return;
    }
    const baseState =
      previous === null
        ? createComposerTypingGuardState()
        : previous.scope === nextScope
          ? previous.state
          : { ...createComposerTypingGuardState(), focused: previous.state.focused };
    const nextState = updateComposerTypingGuard(baseState, {
      type: "requests",
      requestIds,
      now: Date.now(),
    });
    guardRef.current = { scope: nextScope, requestsKey: nextRequestsKey, state: nextState };
    if (nextState.held.size > 0) {
      scheduleIdleRelease(nextScope, nextState.lastTypedAt);
    } else {
      clearIdleTimer();
    }
    publishHeld(nextScope, nextState.held);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates held pending requests before paint when scope or incoming request ids change
  useLayoutEffect(() => {
    syncRequests(scope, requestsKey);
  }, [requestsKey, scope]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the idle release timer on unmount
  useEffect(() => clearIdleTimer, [clearIdleTimer]);

  const onDraftChange = useStableCallback(() => {
    const current = ensureGuard();
    const now = Date.now();
    current.state = updateComposerTypingGuard(current.state, { type: "type", now });
    if (current.state.held.size > 0) {
      scheduleIdleRelease(current.scope, now);
    }
  });

  const onFocus = useStableCallback(() => {
    const current = ensureGuard();
    current.state = updateComposerTypingGuard(current.state, { type: "focus" });
  });

  const releaseForEvent = useStableCallback((type: "blur" | "send") => {
    const current = ensureGuard();
    const hadHeld = current.state.held.size > 0;
    current.state = updateComposerTypingGuard(current.state, { type });
    clearIdleTimer();
    if (hadHeld) {
      publishHeld(current.scope, current.state.held);
    }
  });

  const onBlur = useStableCallback(() => releaseForEvent("blur"));
  const onSend = useStableCallback(() => releaseForEvent("send"));

  const heldRequestIds = heldState.scope === scope ? heldState.held : EMPTY_HELD_REQUEST_IDS;
  return { heldRequestIds, onDraftChange, onFocus, onBlur, onSend };
}
