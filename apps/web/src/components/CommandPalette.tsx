import { useGT, useMessages } from "gt-react";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";

import {
  dispatchCommandPalette,
  getCommandPaletteReturnFocus,
  useCommandPaletteMount,
  useCommandPalettePopupMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import { cn } from "../lib/utils";
import { restoreWorkspaceFocusFromPalette } from "../lib/workspaceFocus";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import {
  getCommandPaletteInputPlaceholder,
  type CommandPaletteReturnContext,
  type SearchOverlayMode,
} from "./CommandPalette.logic";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandDialog, CommandDialogPopup } from "./ui/command";

const LazyCommandPaletteBody = lazy(() =>
  import("./CommandPaletteDialog").then((module) => ({ default: module.CommandPaletteBody })),
);

function CommandPalettePopupMountMarker() {
  useCommandPalettePopupMount();
  return null;
}

/** Takes typing while the palette's views load, so keys pressed on first open are kept. */
function LoadingCommandPaletteInput(props: {
  readonly mode: SearchOverlayMode;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <CommandPaletteContent
      inputProps={{
        placeholder:
          props.mode === "files"
            ? gt`Search files…`
            : props.mode === "content"
              ? gt`Search project contents…`
              : getCommandPaletteInputPlaceholder("root", messages),
      }}
      items={[]}
      mode="none"
      onValueChange={props.onQueryChange}
      value={props.query}
    >
      {null}
    </CommandPaletteContent>
  );
}

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const gt = useGT();
  const state = useCommandPaletteStore();
  const [hasOpened, setHasOpened] = useState(state.open);
  if (state.open && !hasOpened) setHasOpened(true);
  // Text typed before the views loaded seeds only the view it was typed for: any other mode,
  // palette session or later open starts as it would have without the wait.
  const [loading, setLoading] = useState<{
    readonly query: string;
    readonly mode: SearchOverlayMode;
    readonly session: number;
  } | null>(null);
  if (
    loading !== null &&
    (!state.open || loading.mode !== state.mode || loading.session !== state.session)
  ) {
    setLoading(null);
  }
  const loadingQuery = loading?.query ?? "";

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
        {hasOpened ? (
          <CommandDialogPopup
            aria-label={
              state.mode === "files"
                ? gt`File picker`
                : state.mode === "content"
                  ? gt`Search project contents`
                  : gt`Command palette`
            }
            className={cn("overflow-hidden", state.mode === "content" && "h-105")}
            data-command-palette="true"
            data-palette-mode={state.mode}
            data-testid="command-palette"
            finalFocus={() => {
              if (restoreWorkspaceFocusFromPalette()) return false;
              const returnFocus = getCommandPaletteReturnFocus();
              if (returnFocus === false) return false;
              const composer = composerHandleRef.current;
              // Behind the Settings modal the composer is inert and cannot take focus.
              if (!composer || document.querySelector("[data-app-modal]")) return returnFocus;
              composer.focusAtEnd();
              return false;
            }}
            onBackdropPointerDown={() => {
              setOpen(false);
            }}
          >
            <CommandPalettePopupMountMarker />
            <Suspense
              fallback={
                <LoadingCommandPaletteInput
                  mode={state.mode}
                  query={loadingQuery}
                  onQueryChange={(query) =>
                    setLoading({ query, mode: state.mode, session: state.session })
                  }
                />
              }
            >
              <LazyCommandPaletteBody
                mode={state.mode}
                session={state.session}
                openIntent={state.openIntent}
                setOpen={setOpen}
                openChildSearch={openChildSearch}
                initialContext={state.restoredSearch}
                initialQuery={loadingQuery}
                submenuEscapeRef={submenuEscapeRef}
              />
            </Suspense>
          </CommandDialogPopup>
        ) : null}
      </CommandDialog>
    </ComposerHandleContext>
  );
}
