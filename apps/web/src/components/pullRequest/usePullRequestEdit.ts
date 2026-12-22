import { useState } from "react";

/** Copies of unsaved titles and descriptions, read when a view opens. The open view owns its text. */
export const unsavedPullRequestEdits = new Map<string, { base: string; text: string }>();

export function usePullRequestEdit(key: string, current: string) {
  const restore = () => {
    const copy = unsavedPullRequestEdits.get(key);
    if (copy && copy.text !== current) return { ...copy, restored: true, autoFocus: false };
    unsavedPullRequestEdits.delete(key);
    return null;
  };
  const [state, setState] = useState(() => ({ key, edit: restore() }));
  if (state.key !== key) setState({ key, edit: restore() });
  const { edit } = state;
  const base = edit?.base ?? current;
  const show = (next: typeof edit) => setState({ key, edit: next });
  /** Copies what was typed without rendering, for an editor that holds its own text. */
  const keep = (text: string) => {
    // A text box turns the CRLF that descriptions written on GitHub often have into LF.
    if (text === base || text === base.replaceAll("\r\n", "\n"))
      unsavedPullRequestEdits.delete(key);
    else unsavedPullRequestEdits.set(key, { base, text });
  };
  return {
    edit,
    /** The host's text changed while the edit waited: both stay visible until it closes. */
    outdated: edit?.restored === true && base !== current,
    open: () => show({ base: current, text: current, restored: false, autoFocus: true }),
    keep,
    change: (text: string) => {
      if (edit) show({ ...edit, text });
      keep(text);
    },
    /** A copy with other text than this view's came from another view, and stays. */
    close: (text: string) => {
      show(null);
      if (unsavedPullRequestEdits.get(key)?.text === text) unsavedPullRequestEdits.delete(key);
    },
    /** After a failed save. A view opened meanwhile may have dropped the copy. */
    reopen: (text: string) => {
      if (edit) show({ ...edit, text, autoFocus: true });
      if (!unsavedPullRequestEdits.has(key)) keep(text);
    },
  };
}
