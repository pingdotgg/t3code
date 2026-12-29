export interface BrowserAddressEditInput {
  readonly text: string;
  readonly proposedText: string;
}

export interface BrowserAddressEditResult {
  readonly nextText: string;
  readonly submit: string | null;
}

export function resolveBrowserAddressEdit(edit: BrowserAddressEditInput): BrowserAddressEditResult {
  if (!/[\r\n]/.test(edit.proposedText)) {
    return { nextText: edit.proposedText, submit: null };
  }
  const next = edit.proposedText.replace(/[\r\n]+/g, "");
  return next === edit.text || next === ""
    ? { nextText: edit.text, submit: edit.text }
    : { nextText: next, submit: null };
}
