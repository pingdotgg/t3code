/** One command argument in a form's list. Its ID stays while the text or the order changes. */
export interface ArgumentRow {
  readonly id: string;
  readonly value: string;
}

let created = 0;
export const newArgumentRow = (value = ""): ArgumentRow => ({ id: `argument:${created++}`, value });

const LINE_BREAK = /\r\n|\r|\n/;

/** Whether an edit brought in lines. A saved argument can hold a line break of its own. */
export const addsArgumentLines = (previous: string, next: string): boolean =>
  LINE_BREAK.test(next) && !LINE_BREAK.test(previous);

/**
 * Sets a row's text. Lines pasted into it become a row each, blank ones apart. Those are new rows,
 * so an input that keeps its own text is mounted again, and `focus` is the last of them.
 */
export function editArgumentRow(
  rows: ReadonlyArray<ArgumentRow>,
  id: string,
  text: string,
): { readonly rows: ReadonlyArray<ArgumentRow>; readonly focus: string | null } {
  const edited = rows.find((row) => row.id === id);
  if (edited === undefined) return { rows, focus: null };
  if (!addsArgumentLines(edited.value, text)) {
    return { rows: rows.map((row) => (row.id === id ? { id, value: text } : row)), focus: null };
  }
  const lines = text.split(LINE_BREAK).filter((line) => line.trim().length > 0);
  const pasted = (lines.length > 0 ? lines : [""]).map((line) => newArgumentRow(line));
  return {
    rows: rows.flatMap((row) => (row.id === id ? pasted : [row])),
    focus: pasted.at(-1)?.id ?? null,
  };
}

/** Whether an edit only typed a line break, as Return does where an input offers it as text. */
export function typesLineBreak(previous: string, next: string): boolean {
  let at = 0;
  while (at < previous.length && next[at] === previous[at]) at++;
  return next.slice(at) === `\n${previous.slice(at)}`;
}

/**
 * Where Enter in a row goes: the next row, or a new one after a last row with text. Null at the
 * end otherwise, and where the form keeps blank rows, which would save an empty argument.
 */
export function enterArgumentRow(
  rows: ReadonlyArray<ArgumentRow>,
  id: string,
  { keepsBlankRows }: { readonly keepsBlankRows: boolean },
): { readonly rows: ReadonlyArray<ArgumentRow>; readonly focus: string } | null {
  const index = rows.findIndex((row) => row.id === id);
  const row = rows[index];
  if (row === undefined) return null;
  const next = rows[index + 1];
  if (next !== undefined) return { rows, focus: next.id };
  if (keepsBlankRows || row.value.trim() === "") return null;
  const added = newArgumentRow();
  return { rows: [...rows, added], focus: added.id };
}

export const commandArgumentsEqual = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((argument, index) => argument === right[index]);
