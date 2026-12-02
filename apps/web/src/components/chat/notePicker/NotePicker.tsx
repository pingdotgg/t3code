import type { ComposerContextId, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState, type ReactElement } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { noteContextId, type NoteChipRef } from "~/lib/noteContext";
import { useIssueList } from "~/state/issues";

import { openNoteCapture } from "../../issue/NoteCaptureDialog";
import { NOTES_TRACKER } from "../../issue/noteCapture.logic";
import { noteChipRefFromEntry } from "../../issue/noteSelection.logic";
import { NoteTitleText } from "../../issue/NoteTitleText";
import { CheckboxMark } from "../../ui/checkbox";
import {
  Command,
  CommandFooter,
  CommandFooterAction,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "../../ui/command";
import { Kbd } from "../../ui/kbd";
import { ComposerBanner } from "../ComposerBanner";
import {
  notePickerAttachCount,
  notePickerSections,
  orderedPickerNotes,
  togglePickerNote,
} from "./notePicker.logic";

interface NotePickerProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  onAttach: (notes: ReadonlyArray<NoteChipRef>) => void;
  onClose: () => void;
}

export function NotePicker(props: NotePickerProps): ReactElement {
  return (
    <ProjectNotePicker key={JSON.stringify([props.environmentId, props.projectId])} {...props} />
  );
}

function ProjectNotePicker({ environmentId, projectId, onAttach, onClose }: NotePickerProps) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const now = new Date(`${nowMinute}:00Z`);
  const list = useIssueList([
    {
      environmentId,
      input: { state: "open", projectId, host: NOTES_TRACKER, sort: "created", limit: 200 },
    },
  ]);
  const [query, setQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<ComposerContextId>();
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const closed = useRef(false);

  const rows = list.answers.flatMap(([environmentId, answer]) =>
    answer.entries.flatMap((entry) => {
      if (entry.state.category !== "open" || entry.projectId !== projectId) return [];
      const note = noteChipRefFromEntry({ ...entry, environmentId });
      return note === null ? [] : [{ ...entry, note, id: noteContextId(note) }];
    }),
  );
  const folderError = list.answers[0]?.[1].errors[0]?.message;
  const error = list.error ?? folderError ?? null;
  const ready = !list.isPending && error === null;
  const sections = ready ? notePickerSections(rows, { query, now }) : [];
  const visibleIds = sections.flatMap((section) => section.rows.map((row) => row.id));
  const available = new Map(rows.map((row) => [row.id, row.note]));
  const activeId =
    highlightedId !== undefined && visibleIds.includes(highlightedId)
      ? highlightedId
      : visibleIds[0];
  const highlighted = activeId === undefined ? undefined : available.get(activeId);
  const selected = ready ? orderedPickerNotes(selection, available) : [];
  const count = notePickerAttachCount(selected, highlighted);

  const toggle = (id: string) => setSelection((current) => togglePickerNote(current, id));
  const close = (notes?: ReadonlyArray<NoteChipRef>) => {
    if (closed.current) return;
    closed.current = true;
    if (notes !== undefined) onAttach(notes);
    onClose();
  };
  const attach = () => {
    if (selected.length > 0) close(selected);
    else if (highlighted !== undefined) close([highlighted]);
  };

  const placeholder = gt("Search notes");
  return (
    <Command
      mode="none"
      value={query}
      onValueChange={setQuery}
      items={visibleIds}
      onItemHighlighted={(value) => setHighlightedId(visibleIds.find((id) => id === value))}
    >
      <ComposerBanner.Surface
        className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap) **:data-[slot=command-item]:rounded-lg"
        data-composer-command-drawer="true"
        onKeyDownCapture={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
      >
        <CommandInput
          ref={searchRef}
          placeholder={placeholder}
          aria-label={placeholder}
          onKeyDownCapture={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) attach();
            } else if (event.key === "Tab" && !event.shiftKey && activeId !== undefined) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) toggle(activeId);
            }
          }}
        />
        <CommandList
          aria-label={gt("Notes")}
          aria-busy={list.isPending}
          aria-multiselectable
          scrollAreaClassName="min-h-0 max-h-96"
        >
          {sections.map(({ kind, repository, rows }) => (
            <CommandGroup key={repository ?? kind}>
              <CommandGroupLabel>
                {kind === "earlier"
                  ? gt("Earlier", { $context: "day header in the note picker" })
                  : repository === null
                    ? gt("Today", { $context: "day header in the notes list" })
                    : gt("Today · {repository}", { repository })}
              </CommandGroupLabel>
              {rows.map((row) => {
                const checked = selection.has(row.id);
                const imageCount = row.attachmentCount ?? 0;
                return (
                  <CommandItem
                    key={row.id}
                    value={row.id}
                    active={activeId === row.id}
                    aria-selected={checked}
                    onClick={(event) => {
                      event.preventBaseUIHandler();
                      toggle(row.id);
                    }}
                  >
                    <CheckboxMark checked={checked} variant="contrast" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-sans text-xs font-medium in-data-active:*:text-accent-foreground">
                        <NoteTitleText title={row.title} noteKey={row.key} />
                      </span>
                      <span className="truncate text-secondary-label text-xs in-data-active:text-accent-foreground">
                        {imageCount > 0 ? (
                          <>
                            {gt("{count, plural, one {{count} image} other {{count} images}}", {
                              count: imageCount,
                            })}
                            {" · "}
                          </>
                        ) : null}
                        {row.state.name}
                      </span>
                    </span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          ))}
        </CommandList>
        {sections.length === 0 && (
          <div className="flex items-center justify-between gap-2 px-5 py-3 text-secondary-label text-xs">
            {list.isPending ? (
              <p role="status">{gt("Loading notes")}</p>
            ) : error !== null ? (
              <>
                <p role="alert" className="min-w-0 wrap-anywhere">
                  {error}
                </p>
                <CommandFooterAction
                  type="button"
                  onClick={() => {
                    searchRef.current?.focus();
                    if (list.error === null) list.refresh();
                    else list.retry();
                  }}
                >
                  {gt("Retry")}
                </CommandFooterAction>
              </>
            ) : rows.length === 0 ? (
              <>
                <p role="status">{gt("No open notes")}</p>
                <CommandFooterAction
                  type="button"
                  onClick={() => {
                    close();
                    openNoteCapture();
                  }}
                >
                  {gt("New note")}
                </CommandFooterAction>
              </>
            ) : (
              <p role="status">{gt("No notes match")}</p>
            )}
          </div>
        )}
        <CommandFooter>
          <span className="flex items-center gap-3 text-secondary-label text-xs">
            <span className="inline-flex items-center gap-1.5">
              <Kbd aria-hidden>Tab</Kbd>
              {gt("Select")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd aria-hidden>↑↓</Kbd>
              {gt("Move")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd aria-hidden>Esc</Kbd>
              {gt("Close")}
            </span>
          </span>
          <CommandFooterAction
            type="button"
            aria-keyshortcuts="Enter"
            className="ms-auto"
            disabled={count === 0}
            onClick={attach}
          >
            {count === 0
              ? gt("Attach")
              : gt("Attach {count, plural, one {# note} other {# notes}}", { count })}
            <Kbd aria-hidden>↵</Kbd>
          </CommandFooterAction>
        </CommandFooter>
      </ComposerBanner.Surface>
    </Command>
  );
}
