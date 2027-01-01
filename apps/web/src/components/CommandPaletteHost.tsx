import { lazy, Suspense, useRef, useState, type ReactNode } from "react";

import {
  dispatchCommandPalette,
  getCommandPaletteReturnFocus,
  isCommandPalettePopupMounted,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import type { CommandPaletteReturnContext } from "./CommandPalette.logic";
import { CommandDialog } from "./ui/command";

const LazyCommandPaletteDialog = lazy(() =>
  import("./CommandPalette").then((module) => ({
    default: module.CommandPaletteDialog,
  })),
);

/**
 * Hands focus back when code focuses the page behind the open palette; the dialog holds the rest.
 * `inert` would do this too, but Chromium restyles everything under it before the palette paints.
 */
function keepFocusInPalette(page: HTMLDivElement | null) {
  if (!page) return;
  const onFocusIn = (event: FocusEvent) => {
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !page.contains(from)) from.focus({ preventScroll: true });
    if (event.target instanceof HTMLElement) event.target.blur();
  };
  page.addEventListener("focusin", onFocusIn);
  // Keys typed while the palette's code loads must not reach the page.
  const active = page.ownerDocument.activeElement;
  if (active instanceof HTMLElement && page.contains(active)) active.blur();
  return () => page.removeEventListener("focusin", onFocusIn);
}

/**
 * Hides the page from screen readers until the dialog, which does this itself, has loaded.
 * Only the first open shows the overlay, so later opens skip this.
 */
function hidePageWhileLoading(overlay: HTMLDivElement | null) {
  const page = overlay?.previousElementSibling;
  if (!page) return;
  page.setAttribute("aria-hidden", "true");
  return () => page.removeAttribute("aria-hidden");
}

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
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
        <div ref={state.open ? keepFocusInPalette : undefined} className="contents">
          {children}
        </div>
        {dialogMounted ? (
          <Suspense
            fallback={
              state.open ? <div ref={hidePageWhileLoading} className="fixed inset-0 z-50" /> : null
            }
          >
            <LazyCommandPaletteDialog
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
