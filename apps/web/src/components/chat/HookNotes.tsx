import { useGT } from "gt-react";
import { ChevronRightIcon, WebhookIcon } from "lucide-react";
import { use, useId, useState, type ReactNode } from "react";

import type { HookNote } from "~/lib/hookNotes";
import { cn } from "~/lib/utils";
import { TimelineRowCtx } from "./timelineRowContext";

/**
 * Open state for a hook-note disclosure. It lives in the timeline's view state so a
 * virtualized row keeps it when it remounts; the callbacks anchor the row like work entries.
 */
export function useHookNotesDisclosure(
  key: string,
  onToggle: ((collapsed: boolean) => void) | undefined,
  onContentReady: (() => void) | undefined,
) {
  const { workGroupViewState } = use(TimelineRowCtx);
  const stateKey = `hook-notes:${key}`;
  const [expanded, setExpanded] = useState(() => workGroupViewState.expandedEntries.has(stateKey));
  const toggle = () => {
    const next = !expanded;
    onToggle?.(!next);
    if (next) workGroupViewState.expandedEntries.add(stateKey);
    else workGroupViewState.expandedEntries.delete(stateKey);
    setExpanded(next);
  };
  return { expanded, toggle, onBodyMounted: () => onContentReady?.() };
}

export function HookNotesToggle({
  expanded,
  controls,
  onToggle,
  label,
  children,
  className,
}: {
  expanded: boolean;
  controls: string;
  onToggle: () => void;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controls}
      aria-label={label}
      onClick={onToggle}
      className={cn(
        "inline-flex min-w-0 shrink-0 items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground/80 outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        expanded && "text-foreground/80",
        className,
      )}
    >
      <WebhookIcon aria-hidden="true" className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{children}</span>
      <ChevronRightIcon
        aria-hidden="true"
        className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")}
      />
    </button>
  );
}

export function HookNotesBody({
  id,
  notes,
  onMounted,
  className,
}: {
  id: string;
  notes: ReadonlyArray<HookNote>;
  onMounted: () => void;
  className?: string;
}) {
  return (
    <div
      id={id}
      ref={(element) => {
        if (element) onMounted();
      }}
      className={cn(
        "flex cursor-auto flex-col gap-3 rounded-md bg-muted/40 px-3 py-2 select-text",
        className,
      )}
    >
      {notes.map((note) => (
        <div key={note.id} className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="truncate font-medium">{note.hook}</span>
            {note.source ? (
              <>
                <span aria-hidden="true">
                  {/* oxlint-disable-next-line t3code/no-untranslated-copy -- separator between hook-authored names */}
                  &middot;
                </span>
                <span className="truncate">{note.source}</span>
              </>
            ) : null}
          </div>
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground/80">
            {note.text}
          </p>
        </div>
      ))}
    </div>
  );
}

/** A hook's informational message on its own row: collapsed, muted, and named by its hook. */
export function StandaloneHookNoteRow({
  note,
  onToggle,
  onContentReady,
}: {
  note: HookNote;
  onToggle?: ((collapsed: boolean) => void) | undefined;
  onContentReady?: (() => void) | undefined;
}) {
  const gt = useGT();
  const bodyId = useId();
  const { expanded, toggle, onBodyMounted } = useHookNotesDisclosure(
    note.id,
    onToggle,
    onContentReady,
  );
  return (
    <div className="flex min-w-0 flex-col gap-1 py-0.5" data-hook-note={note.hook}>
      <div className="flex min-h-6 min-w-0 items-center">
        <HookNotesToggle
          expanded={expanded}
          controls={bodyId}
          onToggle={toggle}
          label={gt`Hook note from ${{ hook: note.hook }}`}
        >
          {gt`Hook note · ${{ hook: note.hook }}`}
        </HookNotesToggle>
      </div>
      {expanded ? <HookNotesBody id={bodyId} notes={[note]} onMounted={onBodyMounted} /> : null}
    </div>
  );
}
