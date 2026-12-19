import { lazy, Suspense, useRef, type ReactNode } from "react";

import {
  dispatchCommandPalette,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import type { CommandPaletteReturnContext } from "./CommandPalette.logic";

const LazyCommandPaletteDialog = lazy(() =>
  import("./CommandPaletteDialog").then((module) => ({
    default: module.CommandPaletteDialog,
  })),
);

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
      <div className="contents" inert={state.open}>
        {children}
      </div>
      {state.open ? (
        <Suspense fallback={null}>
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
    </ComposerHandleContext>
  );
}
