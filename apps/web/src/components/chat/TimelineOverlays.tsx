import { T, Var } from "gt-react";
import { AtSignIcon, ChevronDownIcon, PaperclipIcon } from "lucide-react";

import { Button } from "../ui/button";
import type { WorkspaceFileDropMode } from "./workspaceFileDrop";

export function WorkspaceFileDropOverlay(props: { readonly mode: WorkspaceFileDropMode }) {
  const insertsPaths = props.mode === "paths";
  const DropIcon = insertsPaths ? AtSignIcon : PaperclipIcon;
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-chat-workspace-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <DropIcon className="size-4 text-primary" aria-hidden="true" />
        {insertsPaths ? <T>Drop to insert paths</T> : <T>Drop files to attach</T>}
        {props.mode === "attach-or-paths" ? (
          <span className="font-normal text-muted-foreground">
            <T>
              Hold <Var>Shift</Var> to insert paths
            </T>
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Sits `bottom` pixels up, clear of the composer and its attached banners. The summary names
 * what waits at the end of the timeline, which is out of view while it shows.
 */
export function ScrollToEndButton(props: {
  readonly bottom: number;
  readonly summary: string | null;
  readonly onScrollToEnd: () => void;
}) {
  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      <Button
        data-scroll-to-end="true"
        onPointerDown={(event) => event.preventDefault()}
        onClick={props.onScrollToEnd}
        className="pointer-events-auto"
        size="xs"
        variant="glass"
      >
        <ChevronDownIcon className="size-3.5" />
        <T>Scroll to end</T>
        {props.summary === null ? null : (
          <span className="text-muted-foreground">
            <span aria-hidden>· </span>
            {props.summary}
          </span>
        )}
      </Button>
    </div>
  );
}
