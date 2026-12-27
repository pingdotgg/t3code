interface PasteOverAllRef {
  current: boolean;
}

/** On paste, before the text changes: whether the selection covers everything in the input. */
export function notePasteOverAll(ref: PasteOverAllRef, input: HTMLInputElement): void {
  ref.current = input.selectionStart === 0 && input.selectionEnd === input.value.length;
}

/** For the change that follows: whether it is a paste that replaced the whole input. */
export function takePasteOverAll(ref: PasteOverAllRef, change: Event): boolean {
  const replacedAll =
    ref.current && change instanceof InputEvent && change.inputType === "insertFromPaste";
  ref.current = false;
  return replacedAll;
}
