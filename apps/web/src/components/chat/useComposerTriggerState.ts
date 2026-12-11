import { useLayoutEffect, useRef, useState } from "react";

import type { ComposerTrigger } from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";

const isSameTrigger = (a: ComposerTrigger | null, b: ComposerTrigger | null) =>
  a !== null && b !== null && a.kind === b.kind && a.rangeStart === b.rangeStart;

/** Edits open suggestions unless Escape dismissed the trigger; caret moves only close, resets can open. */
export function useComposerTriggerState(
  initialTrigger: () => ComposerTrigger | null,
  session?: { readonly key: string; readonly defaultTrigger: ComposerTrigger | null },
) {
  const sessionKey = session?.key ?? "";
  const hasSession = session !== undefined;
  const [override, setOverride] = useState<{
    readonly sessionKey: string;
    readonly trigger: ComposerTrigger | null;
  } | null>(() => (hasSession ? null : { sessionKey: "", trigger: initialTrigger() }));
  const defaultTrigger = hasSession ? session.defaultTrigger : null;
  const trigger =
    override !== null && override.sessionKey === sessionKey ? override.trigger : defaultTrigger;
  // Key handlers read this before React commits the state.
  const activeTriggerRef = useRef(trigger);
  const dismissedTriggerRef = useRef<ComposerTrigger | null>(null);
  const defaultTriggerRef = useRef(defaultTrigger);
  const syncedSessionKeyRef = useRef(sessionKey);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps trigger refs aligned with the active session without forcing a render on plain switches
  useLayoutEffect(() => {
    defaultTriggerRef.current = defaultTrigger;
    if (!hasSession || syncedSessionKeyRef.current === sessionKey) return;
    syncedSessionKeyRef.current = sessionKey;
    activeTriggerRef.current = defaultTrigger;
    dismissedTriggerRef.current = null;
    setOverride((current) =>
      current === null || current.sessionKey === sessionKey ? current : null,
    );
  }, [defaultTrigger, hasSession, sessionKey]);

  const activate = useStableCallback((next: ComposerTrigger | null) => {
    activeTriggerRef.current = next;
    setOverride((current) => {
      if (hasSession && next === null && defaultTriggerRef.current === null) {
        return current === null ? current : null;
      }
      if (current !== null && current.sessionKey === sessionKey && current.trigger === next) {
        return current;
      }
      return { sessionKey, trigger: next };
    });
  });

  /** The trigger at the caret when its menu is the open one, otherwise null. */
  const resolveTrigger = useStableCallback((candidate: ComposerTrigger | null) =>
    isSameTrigger(activeTriggerRef.current, candidate) ? candidate : null,
  );

  /** After a text edit, with the trigger at the caret. */
  const setTrigger = useStableCallback((candidate: ComposerTrigger | null) => {
    if (isSameTrigger(dismissedTriggerRef.current, candidate)) {
      activate(null);
      return;
    }
    dismissedTriggerRef.current = null;
    activate(candidate);
  });

  /** After the caret moved without an edit, with the trigger at the caret. */
  const followCaret = useStableCallback((candidate: ComposerTrigger | null) => {
    if (!isSameTrigger(dismissedTriggerRef.current, candidate)) {
      dismissedTriggerRef.current = null;
    }
    activate(resolveTrigger(candidate));
  });

  const dismissTrigger = useStableCallback((candidate: ComposerTrigger | null) => {
    dismissedTriggerRef.current = candidate;
    activate(null);
  });

  const resetTrigger = useStableCallback((candidate: ComposerTrigger | null) => {
    dismissedTriggerRef.current = null;
    activate(candidate);
  });

  return { trigger, setTrigger, followCaret, resolveTrigger, dismissTrigger, resetTrigger };
}
