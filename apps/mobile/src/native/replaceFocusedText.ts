/** Android's undo history survives setting `value`, so the caller does that. */
export function replaceFocusedText(_edit: {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}): Promise<boolean> | false {
  return false;
}
