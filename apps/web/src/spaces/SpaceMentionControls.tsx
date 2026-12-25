import { useGT, T } from "gt-react";
import { createContext, useContext, useSyncExternalStore } from "react";
import { MarkViewContent, type MarkViewProps } from "@tiptap/react";
import type { SpacePageNavigationTarget } from "@t2code/client-runtime/spaces";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import type {
  SpaceMentionController,
  SpacePageMentionMark,
  SpaceThreadMentionMark,
} from "./mentions";

export const SpaceMentionContext = createContext<{
  owner: SpaceMentionController | null;
  current: () => boolean;
  onOpen: (target: SpacePageNavigationTarget) => void;
  onOpenThread?: ((thread: ScopedThreadRef) => void) | undefined;
} | null>(null);
export function SpaceMentionView({ mark }: MarkViewProps) {
  const gt = useGT();

  const context = useContext(SpaceMentionContext),
    owner = context?.owner ?? null;
  useSyncExternalStore(owner?.subscribe ?? noSubscribe, owner?.getSnapshot ?? noVersion);
  const value = mark.attrs.value as SpacePageMentionMark;
  const presentation = owner?.presentation(value);
  const allowed = !!context?.current() && !!owner?.canActivate(value);
  const activate = async () => {
    if (!allowed || !context?.current()) return;
    const destination = await owner?.activate(value);
    if (destination && context.current() && owner?.current()) context.onOpen(destination);
  };
  return (
    <span
      role="link"
      tabIndex={allowed ? 0 : -1}
      aria-disabled={!allowed}
      contentEditable={false}
      className="cursor-pointer rounded bg-muted px-1"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void activate();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          void activate();
        }
      }}
    >
      <MarkViewContent contentEditable={false} />
      {presentation?.status === "resolved" ? (
        <span>
          {" "}
          · {presentation.icon ? `${presentation.icon} ` : ""}
          {presentation.title}
          {value.type === "block_mention" ? gt` (block)` : ""}
        </span>
      ) : presentation?.status === "unavailable" ? (
        <span>
          <T> (current source unavailable)</T>
        </span>
      ) : null}
    </span>
  );
}
function noSubscribe() {
  return () => {};
}
function noVersion() {
  return 0;
}

/** A session chip: the stored title is the label; it opens the session when the editor can navigate. */
export function SpaceThreadMentionView({ mark }: MarkViewProps) {
  const context = useContext(SpaceMentionContext);
  const { target } = mark.attrs.value as SpaceThreadMentionMark;
  const open = context?.onOpenThread;
  const allowed = !!open && context.current();
  return (
    <span
      role={allowed ? "link" : undefined}
      tabIndex={allowed ? 0 : -1}
      contentEditable={false}
      data-space-thread-mention=""
      className={`rounded bg-muted px-1 ${allowed ? "cursor-pointer" : ""}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (allowed) open(target);
      }}
      onKeyDown={(event) => {
        if (allowed && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          event.stopPropagation();
          open(target);
        }
      }}
    >
      <MarkViewContent contentEditable={false} />
    </span>
  );
}
