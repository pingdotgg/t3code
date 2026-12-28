/**
 * Chromium on macOS composes no dead keys in a password input, or in one that has ever been
 * one, so there the hidden field is a text input that holds one bullet per character and the
 * card keeps the value. Bullets, not CSS masking alone: a screen reader reads a field's value.
 */
const BULLET = "•";

/** Edits whose result in a field of bullets says nothing about the value behind it. */
const UNMAPPABLE_INPUT_TYPES = new Set([
  "historyUndo",
  "historyRedo",
  "insertTranspose",
  "insertFromDrop",
  "deleteByDrag",
]);

export interface SecretMaskRange {
  readonly start: number;
  readonly end: number;
}

export function secretMask(secret: string) {
  return BULLET.repeat(secret.length);
}

/** The secret after the browser replaced `replaced` of its bullets and left `field` behind. */
export function secretAfterReplacement(secret: string, replaced: SecretMaskRange, field: string) {
  const tail = secret.length - replaced.end;
  return (
    secret.slice(0, replaced.start) +
    field.slice(replaced.start, field.length - tail) +
    secret.slice(replaced.end)
  );
}

/**
 * The secret after one edit of its bullets. `selection` is where the caret stood before the
 * edit and `caret` where it stands now: everything after the caret is untouched, and so is
 * everything before the earlier of the two.
 */
export function secretAfterEdit(
  secret: string,
  selection: SecretMaskRange,
  field: string,
  caret: number,
  inputType: string,
) {
  if (UNMAPPABLE_INPUT_TYPES.has(inputType)) return secret;
  const start = Math.min(selection.start, caret, secret.length);
  const tail = Math.min(field.length - caret, secret.length - start);
  return secretAfterReplacement(secret, { start, end: secret.length - tail }, field);
}
