/**
 * Decides an edit of a multiline browser address field: Return submits the address as it was,
 * and pasted line breaks are dropped.
 */
export function resolveBrowserAddressEdit(edit: {
  readonly text: string;
  readonly proposedText: string;
  /** What the edit inserts. Missing when the edit ends a keyboard composition. */
  readonly replacement?: string;
}): { readonly nextText: string; readonly submit: string | null } {
  const { text, proposedText, replacement } = edit;
  if (!/[\r\n]/.test(proposedText)) return { nextText: proposedText, submit: null };
  if (replacement === "\n") return { nextText: text, submit: text };
  return { nextText: proposedText.replace(/[\r\n]+/g, ""), submit: null };
}
