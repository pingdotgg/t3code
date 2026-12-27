import { useRef, useState } from "react";

import {
  continueComposerTrigger,
  resolveActiveComposerTrigger,
} from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import type { ComposerTrigger } from "../../composer-logic";

const isSameTrigger = (a: ComposerTrigger | null, b: ComposerTrigger | null) =>
  a !== null && b !== null && a.kind === b.kind && a.rangeStart === b.rangeStart;

/** Edits open suggestions unless Escape dismissed the trigger; caret moves only close, resets can open. */
export function useComposerTriggerState(initialTrigger: () => ComposerTrigger | null) {
  const [trigger, setActiveTrigger] = useState(initialTrigger);
  // Key handlers read this before React commits the state.
  const activeTriggerRef = useRef(trigger);
  const dismissedTriggerRef = useRef<ComposerTrigger | null>(null);
  const lastCaretRef = useRef<{ readonly text: string; readonly cursor: number } | null>(null);

  const activate = (next: ComposerTrigger | null) => {
    activeTriggerRef.current = next;
    setActiveTrigger(next);
  };

  const dismissTrigger = (candidate: ComposerTrigger | null) => {
    dismissedTriggerRef.current = candidate;
    activate(null);
  };

  const applyEditCandidate = (candidate: ComposerTrigger | null, fromPaste = false) => {
    // A paste is not typing: a pasted `/rc` starts dismissed, while pasting into an open query keeps it open.
    if (fromPaste && candidate && !isSameTrigger(activeTriggerRef.current, candidate)) {
      dismissTrigger(candidate);
      return;
    }
    if (isSameTrigger(dismissedTriggerRef.current, candidate)) {
      activate(null);
      return;
    }
    dismissedTriggerRef.current = null;
    activate(candidate);
  };

  const setTrigger = (candidate: ComposerTrigger | null, fromPaste = false) => {
    lastCaretRef.current = null;
    applyEditCandidate(candidate, fromPaste);
  };

  /** After a text edit in the editor, keeping an active `@` search open across spaces. */
  const editTrigger = (text: string, cursor: number, suppressed: boolean, fromPaste = false) => {
    const active = activeTriggerRef.current;
    const previous = lastCaretRef.current;
    lastCaretRef.current = { text, cursor };
    applyEditCandidate(
      suppressed
        ? null
        : continueComposerTrigger({
            previous:
              previous !== null
                ? { ...previous, trigger: active }
                : active !== null
                  ? { text: null, cursor: active.rangeEnd, trigger: active }
                  : null,
            text,
            cursor,
          }),
      fromPaste,
    );
  };

  /** After the caret moved without an edit. */
  const followCaret = (text: string, cursor: number, suppressed: boolean) => {
    lastCaretRef.current = { text, cursor };
    const candidate = suppressed
      ? null
      : resolveActiveComposerTrigger(activeTriggerRef.current, text, cursor);
    const dismissed = suppressed
      ? null
      : resolveActiveComposerTrigger(dismissedTriggerRef.current, text, cursor);
    if (!isSameTrigger(dismissedTriggerRef.current, dismissed)) {
      dismissedTriggerRef.current = null;
    }
    activate(candidate);
  };

  /** The trigger at the caret when its menu is the open one, otherwise null. */
  const resolveTrigger = (text: string, cursor: number) =>
    resolveActiveComposerTrigger(activeTriggerRef.current, text, cursor);

  /** Replaces the open trigger once its results settled, unless an edit came first. */
  const settleTrigger = (from: ComposerTrigger | null, to: ComposerTrigger | null) => {
    if (activeTriggerRef.current === from) activate(to);
  };

  const resetTrigger = (candidate: ComposerTrigger | null) => {
    lastCaretRef.current = null;
    dismissedTriggerRef.current = null;
    activate(candidate);
  };

  return {
    trigger,
    setTrigger,
    editTrigger,
    followCaret,
    resolveTrigger,
    settleTrigger,
    dismissTrigger,
    resetTrigger,
  };
}
