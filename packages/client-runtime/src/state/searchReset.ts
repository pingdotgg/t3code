/**
 * Whether a debounced search is off because its field was cleared. It stays off until the debounce
 * catches up: a quick retype cancels the debounce for the blank value, which would otherwise bring
 * the previous query back.
 */
export function isSearchReset(input: {
  readonly isCleared: boolean;
  readonly wasReset: boolean;
  readonly isDebouncing: boolean;
}): boolean {
  return input.isCleared || (input.wasReset && input.isDebouncing);
}
