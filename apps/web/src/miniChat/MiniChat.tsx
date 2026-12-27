// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { useEffect, type RefObject } from "react";
import { closeThreadPopout, type ThreadPopout } from "../threadPopoutStore";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";

export function MiniChat({
  popout,
  compact,
  composerRef,
}: {
  popout: ThreadPopout;
  compact: boolean;
  composerRef: RefObject<ChatComposerHandle | null>;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes the native panel and its keyboard focus with the draft's promotion
  useEffect(() => {
    if (!compact) {
      void window.desktopBridge?.quickChat?.expand(popout.name);
      return;
    }
    const child = popout.window;
    const focus = () => composerRef.current?.focusAtEnd();
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        !event.defaultPrevented &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !popout.popups.querySelector('[role="dialog"],[role="menu"],[role="listbox"]')
      ) {
        event.preventDefault();
        closeThreadPopout(popout.threadRef);
      }
    };
    focus();
    child.addEventListener("focus", focus);
    child.addEventListener("keydown", escape);
    return () => {
      child.removeEventListener("focus", focus);
      child.removeEventListener("keydown", escape);
    };
  }, [compact, composerRef, popout]);
  return null;
}
