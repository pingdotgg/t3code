import { Suspense, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  dispatchCommandPalette,
  getCommandPaletteReturnFocus,
  isCommandPalettePopupMounted,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import { lazyPanel } from "../lib/lazyPanel";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import type { CommandPaletteReturnContext } from "./CommandPalette.logic";
import { CommandDialog } from "./ui/command";

const CommandPaletteDialog = lazyPanel(async () => ({
  default: (await import("./CommandPalette")).CommandPaletteDialog,
}));

/** Holds keys typed while the opening palette has no focused field yet, then types them into it. */
function useKeepKeysTypedWhileOpening(open: boolean): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the page is inert until the palette's code loads, so these keys reach only the window
  useLayoutEffect(() => {
    if (!open) return;
    const listeners = new AbortController();
    let typed = "";
    // Keys held for one search must not reach the next one.
    const unsubscribe = useCommandPaletteStore.subscribe((state, previous) => {
      if (state.mode !== previous.mode || state.session !== previous.session) typed = "";
    });
    listeners.signal.addEventListener("abort", unsubscribe, { once: true });
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        // Settings keeps its field focused until the palette opens; only the palette's own keys pass.
        if (event.target instanceof Element && event.target.closest("[data-command-palette]")) {
          return;
        }
        if (event.key === "Backspace") typed = typed.slice(0, -1);
        else if (event.key.length === 1) typed += event.key;
        else return;
        event.preventDefault();
      },
      { capture: true, signal: listeners.signal },
    );
    document.addEventListener(
      "focusin",
      ({ target }) => {
        if (!(target instanceof HTMLInputElement) || !target.closest("[data-command-palette]")) {
          return;
        }
        listeners.abort();
        if (!typed) return;
        // Focus can move during a React commit; the field accepts input once that is done.
        queueMicrotask(() => document.execCommand("insertText", false, typed));
      },
      { signal: listeners.signal },
    );
    return () => listeners.abort();
  }, [open]);
}

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
  useKeepKeysTypedWhileOpening(state.open);
  const [dialogMounted, setDialogMounted] = useState(state.open);
  if (state.open && !dialogMounted) {
    setDialogMounted(true);
  }
  const setOpen = (open: boolean) => dispatchCommandPalette({ _tag: "SetOpen", open });
  const openChildSearch = (mode: "files" | "content", context: CommandPaletteReturnContext) =>
    dispatchCommandPalette({ _tag: "OpenChildSearch", mode, context });
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  const submenuEscapeRef = useRef<(() => boolean) | null>(null);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <CommandDialog
        open={state.open}
        onOpenChange={(open, eventDetails) => {
          // Held Escape emits repeat keydowns; only a fresh press should step back or close.
          if (!open && eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
            eventDetails.cancel();
            return;
          }
          if (!open && eventDetails.reason === "escape-key" && state.mode !== "command") {
            eventDetails.cancel();
            dispatchCommandPalette({ _tag: "BackToCommand" });
            return;
          }
          if (
            !open &&
            eventDetails.reason === "escape-key" &&
            state.mode === "command" &&
            submenuEscapeRef.current?.()
          ) {
            eventDetails.cancel();
            return;
          }
          const closedBeforePopupMounted = !open && !isCommandPalettePopupMounted();
          setOpen(open);
          if (closedBeforePopupMounted) {
            requestAnimationFrame(() => {
              if (useCommandPaletteStore.getState().open || isCommandPalettePopupMounted()) return;
              const target = getCommandPaletteReturnFocus();
              if (target instanceof HTMLElement && target.isConnected) {
                target.focus();
              }
            });
          }
        }}
      >
        <div className="contents" inert={state.open}>
          {children}
        </div>
        {dialogMounted ? (
          <Suspense fallback={null}>
            <CommandPaletteDialog
              mode={state.mode}
              session={state.session}
              openIntent={state.openIntent}
              setOpen={setOpen}
              openChildSearch={openChildSearch}
              initialContext={state.restoredSearch}
              submenuEscapeRef={submenuEscapeRef}
            />
          </Suspense>
        ) : null}
      </CommandDialog>
    </ComposerHandleContext>
  );
}
