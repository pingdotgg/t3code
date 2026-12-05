import type { PreviewAnnotationPayload } from "@t3tools/contracts";
import {
  MODEL_NOTE_MAX_CHARS,
  modelAnnotationTarget,
  parseModelNotes,
  type ModelNote,
} from "@t3tools/client-runtime/model-preview/annotations";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useRef, useState } from "react";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { cn } from "~/lib/utils";

import { editModelNote, useModelNotesByAnnotation } from "../files/modelNotes";

/** A pin's number as the composer and sent messages show it: live blue, or muted once stale. */
function ModelNoteBadge(props: { readonly number: number; readonly stale: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full font-medium text-3xs tabular-nums",
        props.stale
          ? "border border-dashed border-muted-foreground text-muted-foreground"
          : "border border-white bg-primary text-primary-foreground",
      )}
    >
      {props.number}
    </span>
  );
}

/**
 * The numbered lines of each 3D view in the draft, editable in place. The viewer keeps the
 * pins; editing a line here rewrites the note the agent receives.
 */
export function ComposerModelNotes(props: {
  readonly target: ComposerThreadTarget;
  readonly annotations: ReadonlyArray<PreviewAnnotationPayload>;
}) {
  const models = props.annotations.filter((annotation) =>
    modelAnnotationTarget(annotation.pageUrl),
  );
  if (models.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 px-4 pb-2">
      {models.map((annotation) => (
        <ModelNoteRows key={annotation.id} target={props.target} annotation={annotation} />
      ))}
    </div>
  );
}

function ModelNoteRows(props: {
  readonly target: ComposerThreadTarget;
  readonly annotation: PreviewAnnotationPayload;
}) {
  const gt = useGT();
  const found = useModelNotesByAnnotation(props.annotation.id);
  // A draft restored on another client has the lines but not the pins behind them.
  const notes: ReadonlyArray<Pick<ModelNote, "number" | "text" | "stale"> & { id?: string }> =
    found?.entry.notes ?? parseModelNotes(props.annotation.comment) ?? [];
  return notes.map((note) => (
    <div key={note.id ?? note.number} className="flex min-w-0 items-center gap-2 text-sm">
      <ModelNoteBadge number={note.number} stale={note.stale} />
      {found && note.id ? (
        <ModelNoteInput
          text={note.text}
          stale={note.stale}
          label={gt`Note ${{ number: note.number }}`}
          onCommit={(text) => editModelNote(props.target, found.key, found.entry, note.id!, text)}
        />
      ) : (
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            note.stale ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {note.text}
        </span>
      )}
      {note.stale ? (
        <>
          <span className="shrink-0 font-medium text-warning-foreground text-xs">
            {gt({ context: "a note placed on an earlier version of a 3D model" })`Stale`}
          </span>
          {found && note.id ? (
            <button
              type="button"
              aria-label={gt`Remove note ${{ number: note.number }}`}
              onClick={() => editModelNote(props.target, found.key, found.entry, note.id!, null)}
              className="shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </>
      ) : null}
    </div>
  ));
}

/**
 * Edits one note line: Enter or leaving the field saves it, Escape puts the saved text back. A
 * refused save keeps the text as typed.
 */
function ModelNoteInput(props: {
  readonly text: string;
  readonly stale: boolean;
  readonly label: string;
  readonly onCommit: (text: string) => boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelledRef = useRef(false);
  return (
    <input
      value={draft ?? props.text}
      aria-label={props.label}
      maxLength={MODEL_NOTE_MAX_CHARS}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        const text = draft?.trim();
        if (cancelledRef.current) {
          cancelledRef.current = false;
        } else if (text && text !== props.text && !props.onCommit(text)) {
          return;
        }
        setDraft(null);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancelledRef.current = true;
          event.currentTarget.blur();
        }
      }}
      className={cn(
        "min-w-0 flex-1 bg-transparent caret-primary outline-none",
        props.stale ? "text-muted-foreground" : "text-foreground",
      )}
    />
  );
}
