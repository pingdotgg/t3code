// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { T, part, plural, useGT } from "gt-react";
import { AtSignIcon, MessagesSquareIcon, PaperclipIcon } from "lucide-react";

import { MessageScrollerButton } from "../ui/message-scroller";
import { useIsReferenceDrag, useThreadContextDragCount } from "./threadContextDrag";

export function WorkspaceFileDropOverlay() {
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-chat-workspace-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
        <T>Drop files to attach</T>
      </div>
    </div>
  );
}

/** Shows while a sidebar thread or any other reference is dragged over the chat, which marks itself `data-thread-context-over`. */
export function ThreadContextDropOverlay() {
  const gt = useGT();
  const count = useThreadContextDragCount();
  const isReference = useIsReferenceDrag();
  if (count === 0) return null;
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 hidden items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035] in-data-[thread-context-over]:flex"
      data-chat-thread-context-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border bg-popover px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        {isReference ? (
          <AtSignIcon className="size-4 text-primary" aria-hidden="true" />
        ) : (
          <MessagesSquareIcon className="size-4 text-primary" aria-hidden="true" />
        )}
        {isReference
          ? gt`Drop to add to your message`
          : gt`${plural(
              { count },
              {
                one: part`Drop chat to attach`,
                other: part`Drop ${{ count }} chats to attach`,
              },
            )}`}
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
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex select-none justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      <MessageScrollerButton
        data-scroll-to-end="true"
        onPointerDown={(event) => event.preventDefault()}
        onClick={props.onScrollToEnd}
        size={props.summary === null ? "icon-sm" : "sm"}
      >
        <span className={props.summary === null ? "sr-only" : undefined}>
          <T>Scroll to end</T>
        </span>
        {props.summary === null ? null : (
          <span className="text-muted-foreground">
            <span aria-hidden>· </span>
            {props.summary}
          </span>
        )}
      </MessageScrollerButton>
    </div>
  );
}
