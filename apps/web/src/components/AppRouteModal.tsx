import {
  DialogContent as DialogContentPrimitive,
  type DialogOpenChangeReason,
} from "@ui-sdk/react/dialog";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useRouter } from "@tanstack/react-router";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";

import { getCommandPaletteOpener } from "../commandPaletteStore";
import { useNativeTitlebarHeight } from "../lib/windowControlsOverlay";
import { requestWorkspaceContentFocus, requestWorkspaceFocus } from "../lib/workspaceFocus";
import { useCloseAppModal } from "./sidebar/mainAppLocation";
import { GlobalVoiceInputIndicator } from "./chat/GlobalVoiceInputIndicator";
import { Button } from "./ui/button";
import { Dialog, DialogBackdrop, DialogClose, type DialogActions } from "./ui/dialog";
import { closeOpenPopups } from "./ui/open-popups";
import { withDataSlot } from "./ui/primitive";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/**
 * Large modal for the Settings and Usage routes. Esc, the close button, or a press on the
 * backdrop returns to the page that opened it. Keyboard guards that skip dialogs exempt
 * `[data-app-modal]`, because these pages own their shortcuts.
 */
export function AppRouteModal({
  label,
  actionsRef,
  children,
}: {
  label: string;
  actionsRef?: RefObject<DialogActions | null>;
  children: ReactNode;
}) {
  const closeAppModal = useCloseAppModal();
  const [open, setOpen] = useState(true);
  // Text selection that ends on the backdrop is not a dismissal.
  const backdropPressRef = useRef(false);
  const closeReasonRef = useRef<DialogOpenChangeReason | null>(null);
  const closeSourceRef = useRef<string | null>(null);
  // Focus the surface, not its first control: no stray focus ring, no phone keyboard.
  // On close, return focus to the opener only after a keyboard close (Esc, or a shortcut that
  // closes through `actionsRef`); after a pointer close it would paint a focus ring.
  const popupRef = useRef<HTMLDivElement>(null);
  const [opener] = useState(
    () =>
      getCommandPaletteOpener() ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null),
  );
  // Clear the native window controls (macOS traffic lights, the Windows and Linux caption
  // buttons). Below sm the modal fills the window and leaves that strip empty; up to lg its
  // 1.5rem inset is shorter than the strip.
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const router = useRouter();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- popups opened before a keyboard shortcut opened the modal would stay drawn above it
  useEffect(closeOpenPopups, []);
  // Leaving the page without closing (Navigation: Back) unmounts a focused field during a
  // commit, when React no longer delivers its blur, so commit-on-blur rows would drop what was
  // typed. Blur text fields before the navigation renders; other controls keep their focus.
  // Not onBeforeNavigate: the router skips it while a past redirect is still recorded.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- router listener that blurs a field before navigation unmounts it
  useEffect(
    () =>
      router.subscribe("onBeforeLoad", ({ pathChanged }) => {
        const focused = document.activeElement;
        if (pathChanged && focused?.matches("input, textarea, [contenteditable]")) {
          blurFocusedWithin(popupRef.current);
        }
      }),
    [router],
  );

  return (
    <Dialog
      open={open}
      actionsRef={actionsRef}
      // Portaled layers outside this tree (toasts, confirm dialogs) are not backdrop presses.
      disablePointerDismissal
      persistentElements={["[data-theme-editor-panel]"]}
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen) return;
        // Held Esc repeats after a nested popup closes should not dismiss the modal.
        if (
          eventDetails.reason === "escape-key" &&
          eventDetails.event &&
          "repeat" in eventDetails.event &&
          eventDetails.event.repeat
        ) {
          return eventDetails.cancel();
        }
        // Esc from a layer outside this modal is that layer's to handle.
        const target = eventDetails.event?.target;
        if (
          eventDetails.reason === "escape-key" &&
          target !== document.body &&
          target instanceof Node &&
          !popupRef.current?.contains(target)
        ) {
          return eventDetails.cancel();
        }
        // Closing unmounts a focused field without a blur, so commit-on-blur rows would
        // drop what was typed. Blur first so they commit.
        blurFocusedWithin(popupRef.current);
        closeReasonRef.current = eventDetails.reason;
        closeSourceRef.current = eventDetails.source;
        setOpen(false);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) void closeAppModal();
      }}
    >
      <DialogBackdrop
        className="[-webkit-app-region:no-drag]"
        onPointerDown={(event) => {
          backdropPressRef.current = event.target === event.currentTarget;
        }}
        onPointerUp={(event) => {
          if (event.target !== event.currentTarget) backdropPressRef.current = false;
        }}
        onClick={(event) => {
          if (backdropPressRef.current && event.target === event.currentTarget) {
            closeSourceRef.current = "mouse";
            closeReasonRef.current = "outside-press";
            blurFocusedWithin(popupRef.current);
            setOpen(false);
          }
          backdropPressRef.current = false;
        }}
      />
      <DialogContentPrimitive
        ref={popupRef}
        initialFocus={() => popupRef.current}
        finalFocus={() => {
          const keyboardClose =
            closeSourceRef.current === "keyboard" ||
            closeReasonRef.current === "escape-key" ||
            closeReasonRef.current === "imperative";
          if (!keyboardClose) return null;
          if (!opener?.isConnected || opener === document.body) {
            // Dismissing a popup on open can remove its focused control.
            requestWorkspaceContentFocus();
            return null;
          }
          if (!opener.closest("[inert]")) return opener;
          // The thread behind the modal stays inert until the route closes, so its area
          // takes focus once it is usable again.
          const area = opener.closest<HTMLElement>("[data-workspace-area]");
          if (area?.dataset.workspaceArea)
            requestWorkspaceFocus({ area: area.dataset.workspaceArea });
          return null;
        }}
        aria-label={label}
        data-app-modal=""
        render={withDataSlot("dialog-popup")}
        style={
          {
            "--app-modal-titlebar-height": `${nativeTitlebarHeight}px`,
            "--app-modal-top-inset": `max(env(safe-area-inset-top), ${nativeTitlebarHeight}px)`,
            "--app-modal-sm-top": `max(1.5rem, ${nativeTitlebarHeight}px)`,
          } as CSSProperties
        }
        className="fixed inset-0 sm:top-(--app-modal-sm-top) sm:bottom-6 lg:top-0 lg:bottom-0 m-auto flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background max-sm:pt-(--app-modal-top-inset) max-sm:pb-safe text-foreground outline-none transition-[opacity,scale] duration-150 ease-out [-webkit-app-region:no-drag] data-ending-style:scale-[0.985] data-ending-style:opacity-0 data-starting-style:scale-[0.985] data-starting-style:opacity-0 sm:h-[min(60rem,calc(100dvh-var(--app-modal-sm-top)-1.5rem))] sm:w-[min(80rem,calc(100vw-3rem))] sm:rounded-2xl sm:border sm:shadow-2xl/40 lg:h-[min(60rem,calc(100dvh-5rem))] lg:w-[min(80rem,calc(100vw-5rem))]"
      >
        {/* The emptied strip still moves the window, as the titlebar it replaces does. */}
        <div
          aria-hidden
          className="absolute inset-x-0 top-0 hidden h-(--app-modal-titlebar-height) [-webkit-app-region:drag] max-sm:block"
        />
        {children}
        <GlobalVoiceInputIndicator />
      </DialogContentPrimitive>
    </Dialog>
  );
}

function blurFocusedWithin(container: HTMLElement | null) {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && container?.contains(focused)) focused.blur();
}

export function AppRouteModalClose() {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <DialogClose aria-label={gt`Close`} render={<Button size="icon-sm" variant="ghost" />} />
      }
      label={
        <>
          <T>Close (Esc)</T>
        </>
      }
      side="bottom"
    >
      <XIcon />
    </SharedTooltipTrigger>
  );
}
