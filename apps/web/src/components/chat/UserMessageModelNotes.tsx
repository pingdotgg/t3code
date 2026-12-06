import {
  parseModelNotes,
  type ModelAnnotationTarget,
} from "@t3tools/client-runtime/model-preview/annotations";
import { T } from "gt-react";
import { BoxIcon, LinkIcon } from "lucide-react";
import { use } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";

import { requestModelView } from "../files/modelNotes";
import { TimelineRowCtx } from "./timelineRowContext";

/**
 * A sent 3D view's notes as numbered lines, with an `Open view` link that reopens the workspace
 * file at the camera they were written from. The capture shows above the bubble as an image.
 */
export function UserMessageModelNotes(props: {
  readonly model: ModelAnnotationTarget;
  readonly comment: string;
}) {
  const ctx = use(TimelineRowCtx);
  const { model } = props;
  const notes = parseModelNotes(props.comment) ?? [];
  const { path, view } = model;
  const threadRef = ctx.threadRef;
  const openView =
    path !== null && view !== null && threadRef
      ? () => {
          requestModelView(ctx.activeThreadEnvironmentId, path, view);
          useRightPanelStore.getState().openFile(threadRef, path);
        }
      : null;
  return (
    <span className="flex flex-col gap-1.5">
      {notes.map((note) => (
        <span key={note.number} className="flex min-w-0 gap-2">
          <span className="shrink-0 font-semibold text-muted-foreground tabular-nums">
            {note.number}
          </span>
          <span className={cn("min-w-0", note.stale && "text-muted-foreground")}>{note.text}</span>
        </span>
      ))}
      <span className="flex min-w-0 items-center gap-1.5">
        {openView ? (
          <button
            type="button"
            onClick={openView}
            className="inline-flex shrink-0 items-center gap-1.5 font-medium text-info-foreground hover:underline"
          >
            <LinkIcon className="size-3.5" />
            <T>Open view</T>
          </button>
        ) : (
          <BoxIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate text-muted-foreground text-xs">{model.name}</span>
      </span>
    </span>
  );
}
