import {
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type SyntheticEvent,
} from "react";

// Not the usual "•": Chromium treats a text input that holds only common mask characters as a
// password input, which on macOS stops dead keys again.
const BULLET = "⦁";

export interface MaskedEdit {
  readonly value: string;
  /** Where the caret goes, counted in bullets. */
  readonly caret: number;
}

/** One bullet per character, so an emoji is deleted whole. */
function maskSecret(value: string): string {
  return BULLET.repeat(Array.from(value).length);
}

/** Replaces the characters between two bullet positions. */
function replaceMasked(value: string, start: number, end: number, inserted: string): MaskedEdit {
  const characters = Array.from(value);
  return {
    value: characters.slice(0, start).join("") + inserted + characters.slice(end).join(""),
    caret: start + Array.from(inserted).length,
  };
}

/** Applies an edit made to the bullets: `text` is the field after it, `caret` the end of what it inserted. */
export function editMaskedSecret(value: string, text: string, caret: number): MaskedEdit {
  const length = Array.from(value).length;
  const after = text.slice(caret);
  // Whatever replaced the whole field left none of its bullets.
  if (after.length > length || after !== BULLET.repeat(after.length)) {
    return replaceMasked(value, 0, length, text);
  }
  const end = length - after.length;
  let start = 0;
  while (start < end && start < caret && text[start] === BULLET) start += 1;
  return replaceMasked(value, start, end, text.slice(start, caret));
}

/** macOS combines dead keys in every field but a password one. iPadOS also reports a Mac platform. */
export const passwordInputDropsDeadKeys = () =>
  navigator.platform.startsWith("Mac") && navigator.maxTouchPoints <= 1;

/**
 * Props for a text input that holds bullets in place of `value`, so neither the screen nor the
 * accessibility tree gets the secret. With `active` false it is a plain controlled input.
 */
export function useSecretMask(props: {
  readonly active: boolean;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const { active, value, onChange } = props;
  // Rewriting the field cancels a composition, so a pending accent stays in it until it is committed.
  const [composingText, setComposingText] = useState<string | null>(null);
  const composedRange = useRef<{ readonly start: number; readonly end: number } | null>(null);

  const commit = (field: HTMLInputElement, edit: MaskedEdit) => {
    // Written here because React's own write would move the caret to the end.
    field.value = maskSecret(edit.value);
    field.setSelectionRange(edit.caret, edit.caret);
    onChange(edit.value);
  };
  const keepInField = (event: ClipboardEvent | DragEvent) => {
    if (active) event.preventDefault();
  };

  return {
    value: active ? (composingText ?? maskSecret(value)) : value,
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const field = event.currentTarget;
      if (!active) onChange(field.value);
      else if ("isComposing" in event.nativeEvent && event.nativeEvent.isComposing)
        setComposingText(field.value);
      else {
        setComposingText(null);
        const caret = field.selectionEnd ?? field.value.length;
        commit(field, editMaskedSecret(value, field.value, caret));
      }
    },
    onCompositionStart: (event: SyntheticEvent<HTMLInputElement>) => {
      const { selectionStart, selectionEnd } = event.currentTarget;
      if (active) composedRange.current = { start: selectionStart ?? 0, end: selectionEnd ?? 0 };
    },
    onCompositionEnd: (event: SyntheticEvent<HTMLInputElement>) => {
      const field = event.currentTarget;
      const range = composedRange.current;
      composedRange.current = null;
      setComposingText(null);
      if (!active || range === null) return;
      const after = Array.from(value).length - range.end;
      const inserted = field.value.slice(range.start, field.value.length - after);
      commit(field, replaceMasked(value, range.start, range.end, inserted));
    },
    // As in a password input, the value cannot be copied or dragged out.
    onCopy: keepInField,
    onCut: keepInField,
    onDragStart: keepInField,
  };
}
