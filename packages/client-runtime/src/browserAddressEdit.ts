/**
 * Decides an edit of a multiline browser address field: Return submits the address as it was,
 * and pasted line breaks are dropped.
 */
export function resolveBrowserAddressEdit(edit: {
  readonly text: string;
  readonly proposedText: string;
  /** The selection before the edit. Only asked for when the edit has a line break. */
  readonly getSelection: () => { readonly start: number; readonly end: number } | undefined;
}): { readonly nextText: string; readonly submit: string | null } {
  const { text, proposedText } = edit;
  if (!/[\r\n]/.test(proposedText)) return { nextText: proposedText, submit: null };
  const nextText = proposedText.replace(/[\r\n]+/g, "");
  const selection = edit.getSelection();
  // Without the selection, Return over part of the address looks like pasting a shorter one.
  const isReturn =
    selection !== undefined &&
    proposedText === `${text.slice(0, selection.start)}\n${text.slice(selection.end)}`;
  return isReturn || nextText === text || nextText === ""
    ? { nextText: text, submit: text }
    : { nextText, submit: null };
}
