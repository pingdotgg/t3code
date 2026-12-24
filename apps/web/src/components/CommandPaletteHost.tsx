import { resolvePastedPath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import { lazy, Suspense, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  dispatchCommandPalette,
  getCommandPaletteReturnFocus,
  useCommandPaletteMount,
  useCommandPalettePopupMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext, useComposerHandleContext } from "../composerHandleContext";
import { trackRequiredChunkLoad } from "../lib/chunkReloadGuard";
import { cn } from "../lib/utils";
import { restoreWorkspaceFocusFromPalette } from "../lib/workspaceFocus";
import { useConnectedEnvironmentIds } from "../state/environments";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import type {
  CommandPaletteOpenIntent,
  CommandPaletteReturnContext,
  SearchOverlayMode,
} from "./CommandPalette.logic";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandDialog, CommandDialogPopup } from "./ui/command";
import { Spinner } from "./ui/spinner";

const PaletteViews = lazy(() => trackRequiredChunkLoad(() => import("./CommandPalette")));

export interface CommandPaletteDialogProps {
  readonly mode: SearchOverlayMode;
  readonly session: number;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openChildSearch: (
    mode: "files" | "content",
    context: CommandPaletteReturnContext,
  ) => void;
  readonly initialContext: CommandPaletteReturnContext | undefined;
  readonly submenuEscapeRef: RefObject<(() => boolean) | null>;
}

// Keep the input available on the first shortcut, even on a slow remote connection.
// Replacing it during IME composition would discard an uncommitted character.
function PaletteSession(props: CommandPaletteDialogProps) {
  const gt = useGT();
  const [typed, setTyped] = useState<string>();
  const [composition, setComposition] = useState<PromiseWithResolvers<void>>();
  // Before a view opens, only a connected environment can be the default browse target.
  const canBrowsePaths = useConnectedEnvironmentIds().length > 0 && props.mode === "command";
  const intent = props.openIntent;
  // Submenus pop on Backspace and the folder picker seeds its path in the loaded view;
  // typing there before it loads would skip both.
  const acceptsTyping =
    props.mode !== "command" ||
    props.initialContext !== undefined ||
    intent === null ||
    intent.kind === "search";
  const initial = props.initialContext?.query ?? (intent?.kind === "search" ? intent.query : "");
  const pending = (
    <CommandPaletteContent
      aria-label={
        props.mode === "files"
          ? gt`File picker`
          : props.mode === "content"
            ? gt`Search project contents`
            : gt`Command palette`
      }
      escapeLabel={props.mode === "command" ? undefined : gt`Back`}
      mode="none"
      value={typed ?? initial}
      onValueChange={(next) =>
        setTyped(canBrowsePaths ? resolvePastedPath(typed ?? initial, next) : next)
      }
      inputProps={{
        disabled: !acceptsTyping,
        onCompositionStart: () => setComposition(Promise.withResolvers<void>()),
        onCompositionEnd: (event) => {
          setTyped(event.currentTarget.value);
          composition?.resolve();
          setComposition(undefined);
        },
      }}
    >
      <div className="flex justify-center py-4">
        <Spinner />
      </div>
    </CommandPaletteContent>
  );
  return (
    <Suspense fallback={pending}>
      <PaletteViews {...props} typed={typed} composition={composition?.promise} />
    </Suspense>
  );
}

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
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
          setOpen(open);
        }}
      >
        <div className="contents" inert={state.open}>
          {children}
        </div>
        <CommandPaletteDialog
          mode={state.mode}
          session={state.session}
          openIntent={state.openIntent}
          setOpen={setOpen}
          openChildSearch={openChildSearch}
          initialContext={state.restoredSearch}
          submenuEscapeRef={submenuEscapeRef}
        />
      </CommandDialog>
    </ComposerHandleContext>
  );
}

function CommandPalettePopupMountMarker() {
  useCommandPalettePopupMount();
  return null;
}

function CommandPaletteDialog(props: CommandPaletteDialogProps) {
  const gt = useGT();
  const composerHandleRef = useComposerHandleContext();

  return (
    <CommandDialogPopup
      aria-label={
        props.mode === "files"
          ? gt`File picker`
          : props.mode === "content"
            ? gt`Search project contents`
            : gt`Command palette`
      }
      className={cn("overflow-hidden", props.mode === "content" && "h-105")}
      data-command-palette="true"
      data-palette-mode={props.mode}
      data-testid="command-palette"
      finalFocus={() => {
        if (restoreWorkspaceFocusFromPalette()) return false;
        const returnFocus = getCommandPaletteReturnFocus();
        if (returnFocus === false) return false;
        const composer = composerHandleRef?.current;
        // Behind the Settings modal the composer is inert and cannot take focus.
        if (!composer || document.querySelector("[data-app-modal]")) return returnFocus;
        composer.focusAtEnd();
        return false;
      }}
      onBackdropPointerDown={() => {
        props.setOpen(false);
      }}
    >
      <CommandPalettePopupMountMarker />
      <PaletteSession key={`${props.session}:${props.mode}`} {...props} />
    </CommandDialogPopup>
  );
}
