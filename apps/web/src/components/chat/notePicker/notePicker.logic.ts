import type { IssueListEntry } from "@t3tools/contracts";

import type { NoteChipRef } from "~/lib/noteContext";

import { groupNotesByDay } from "../../notes/noteGrouping.logic";
import { noteQueryWords, noteTitleMatches } from "./noteSearch";

export interface NotePickerSection<Row extends IssueListEntry = IssueListEntry> {
  readonly kind: "today" | "earlier";
  readonly repository: string | null;
  readonly rows: ReadonlyArray<Row>;
}

export function notePickerSections<Row extends IssueListEntry>(
  rows: ReadonlyArray<Row>,
  options: { readonly query: string; readonly now: Date; readonly timeZone?: string },
): ReadonlyArray<NotePickerSection<Row>> {
  const words = noteQueryWords(options.query);
  const matching = rows.filter(
    (row) => row.state.category === "open" && noteTitleMatches(row.title, words),
  );
  const groups = groupNotesByDay(matching, options);
  const today = groups.find((group) => group.day.kind === "today");
  const sections: NotePickerSection<Row>[] =
    today?.open.map((group) => ({ kind: "today", ...group })) ?? [];
  const earlier = groups
    .filter((group) => group.day.kind !== "today")
    .flatMap((group) => group.open.flatMap((repository) => repository.rows));
  if (earlier.length > 0) sections.push({ kind: "earlier", repository: null, rows: earlier });
  return sections;
}

export function togglePickerNote(selection: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(selection);
  if (!next.delete(id)) next.add(id);
  return next;
}

export function orderedPickerNotes(
  selection: ReadonlySet<string>,
  available: ReadonlyMap<string, NoteChipRef>,
): ReadonlyArray<NoteChipRef> {
  const notes: NoteChipRef[] = [];
  for (const id of selection) {
    const note = available.get(id);
    if (note !== undefined) notes.push(note);
  }
  return notes;
}

export function notePickerAttachCount(
  selected: ReadonlyArray<NoteChipRef>,
  highlighted: NoteChipRef | undefined,
): number {
  return selected.length || Number(highlighted !== undefined);
}
