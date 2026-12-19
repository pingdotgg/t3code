import { resolveEventKeys } from "@t3tools/shared/keybindingMatching";

/**
 * What a new version of the file on disk means for an editor holding `baseline`. A change that
 * lands while a save is out is never the save's own unless it is the saved text itself.
 */
export function diskChange(input: {
  readonly source: string;
  readonly baseline: string;
  readonly dirty: boolean;
  readonly saving: string | null;
}): "follow" | "stale" | "settle" | "ignore" {
  if (input.saving !== null) return input.source === input.saving ? "ignore" : "stale";
  if (input.source === input.baseline) return input.dirty ? "settle" : "ignore";
  return input.dirty ? "stale" : "follow";
}

/** One change on disk the person has not settled. Each change is its own, even with the same text. */
export interface DiskChange {
  readonly source: string;
}

/** The warning after a save: the change the person saved over is settled, any later one stays. */
export const staleAfterSave = (now: DiskChange | null, overwrote: DiskChange | null) =>
  now === overwrote ? null : now;

/** Plain Cmd+S on macOS or Ctrl+S elsewhere; another modifier makes it a different shortcut. */
export const isSaveChord = (
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  mac: boolean,
) =>
  (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
  !event.shiftKey &&
  !event.altKey &&
  resolveEventKeys(event).has("s");

export interface WorkflowDefinitionFolder<T> {
  readonly folder: string;
  readonly files: ReadonlyArray<{ readonly file: T; readonly basename: string }>;
}

/** Splits top-level workflow entry files from read-only subfolder modules grouped by folder path. */
export function groupWorkflowDefinitionFiles<
  T extends { readonly name: string; readonly readonly?: boolean | undefined },
>(
  files: ReadonlyArray<T>,
): {
  readonly topLevel: ReadonlyArray<T>;
  readonly folders: ReadonlyArray<WorkflowDefinitionFolder<T>>;
} {
  const topLevel: Array<T> = [];
  const folderMap = new Map<string, Array<{ readonly file: T; readonly basename: string }>>();
  for (const file of files) {
    const slash = file.name.lastIndexOf("/");
    if (slash === -1 && file.readonly !== true) {
      topLevel.push(file);
      continue;
    }
    const folder = slash === -1 ? "" : file.name.slice(0, slash);
    const basename = slash === -1 ? file.name : file.name.slice(slash + 1);
    const bucket = folderMap.get(folder) ?? [];
    bucket.push({ file, basename });
    folderMap.set(folder, bucket);
  }
  const folders = [...folderMap.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([folder, grouped]) => ({ folder, files: grouped }));
  return { topLevel, folders };
}
