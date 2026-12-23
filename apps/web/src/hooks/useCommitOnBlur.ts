import { type ChangeEvent, type FocusEvent, type KeyboardEvent, useRef, useState } from "react";

export function useCommitOnBlur(
  value: string,
  onCommit: (next: string) => void,
  normalizeDraft?: (previous: string, next: string) => string,
) {
  const [draft, setDraft] = useState<string | null>(null);
  const valueOnFocus = useRef(value);
  // Left while read-only: neither saved nor dropped, so it is marked until someone returns to it.
  const [unfinished, setUnfinished] = useState(false);

  return {
    value: draft ?? value,
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const next = event.target.value;
      setDraft(normalizeDraft ? normalizeDraft(draft ?? value, next) : next);
    },
    onFocus: () => {
      valueOnFocus.current = value;
      setDraft(draft ?? value);
      setUnfinished(false);
    },
    onBlur: (event: FocusEvent<HTMLInputElement>) => {
      const next = draft ?? value;
      if (event.target.readOnly && next !== valueOnFocus.current && next !== value) {
        setUnfinished(true);
        return;
      }
      setDraft(null);
      if (next !== valueOnFocus.current && next !== value) {
        onCommit(next);
      }
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        (event.target as HTMLInputElement).blur();
      }
    },
    ...(unfinished && draft !== value ? { "aria-invalid": true } : {}),
  };
}
