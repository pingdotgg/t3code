import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import type { NoteChipRef } from "~/lib/noteContext";

export interface NotesSearch {
  readonly q: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
  readonly projectId: ProjectId | undefined;
  readonly key: string | undefined;
}

export type NoteLinkTarget = Pick<NoteChipRef, "environmentId" | "projectId" | "key">;

const bounded = (value: unknown): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed ? trimmed.slice(0, splitsSurrogatePair(trimmed, 200) ? 199 : 200) : undefined;
};

// Own keys overwrite the parent's raw search, including params that fail validation.
export function notesSearchFromUrl(raw: Record<string, unknown>): NotesSearch {
  return {
    q: bounded(raw.q),
    environmentId: bounded(raw.environmentId) as EnvironmentId | undefined,
    projectId: bounded(raw.projectId) as ProjectId | undefined,
    key: bounded(raw.key),
  };
}

export function noteLinkOptions({ environmentId, projectId, key }: NoteLinkTarget): {
  readonly to: "/notes";
  readonly search: NotesSearch;
} {
  return { to: "/notes", search: { q: undefined, environmentId, projectId, key } };
}

/** A note's key names it within its environment; the project in the URL is only where a link came from. */
export function isSelectedNote(search: NotesSearch, note: NoteLinkTarget): boolean {
  return (
    search.environmentId === note.environmentId &&
    search.projectId !== undefined &&
    search.key === note.key
  );
}
