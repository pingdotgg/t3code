import type { TextInputProps, TextInputRef } from "nitro-ui-renderer";
import { useRef, useState } from "react";

/**
 * Holds a TextInput at the text being saved, so closing the screen on success loses nothing typed
 * in the meantime. Spread `inputProps` on the input.
 */
export function useInputSaveLock() {
  const held = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  return {
    saving,
    /** Ends editing and returns the text to save, or null while another save is running. */
    begin: (input: TextInputRef | null, draft: string): string | null => {
      if (held.current !== null) return null;
      // Blurring commits what the keyboard is still composing, so it comes before reading the text.
      input?.blur();
      const text = input?.text ?? draft;
      held.current = text;
      setSaving(true);
      return text;
    },
    end: () => {
      held.current = null;
      setSaving(false);
    },
    inputProps: {
      isUserInteractionEnabled: !saving,
      // Not `edit.text`: for a composition Android commits late, that is the text from before it.
      onBeforeTextChange: (edit) => held.current ?? edit.proposedText,
    } satisfies TextInputProps,
  };
}
