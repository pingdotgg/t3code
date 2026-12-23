import {
  dropPullRequestEdit,
  keepPullRequestEdit,
  pullRequestEditOutdated,
  restorePullRequestEdit,
  unsavedPullRequestEdits,
  type PullRequestEdit,
} from "@t3tools/client-runtime/pull-request-editing";
import { useState } from "react";

type OpenEdit = PullRequestEdit & { readonly autoFocus: boolean };

function restore(key: string, current: string): OpenEdit | null {
  const edit = restorePullRequestEdit(key, current);
  return edit && { ...edit, autoFocus: false };
}

export function usePullRequestEdit(key: string, current: string) {
  const [state, setState] = useState(() => ({ key, edit: restore(key, current) }));
  if (state.key !== key) setState({ key, edit: restore(key, current) });
  const { edit } = state;
  // A save can settle after the view moved to another pull request.
  const show = (next: OpenEdit | null) =>
    setState((shown) => (shown.key === key ? { key, edit: next } : shown));
  /** Copies what was typed without rendering, for an editor that holds its own text. */
  const keep = (text: string) => {
    if (edit) keepPullRequestEdit(key, { ...edit, text }, current);
  };
  return {
    edit,
    outdated: pullRequestEditOutdated(edit, current),
    open: () => show({ base: current, text: current, restored: false, autoFocus: true }),
    keep,
    change: (text: string) => {
      if (edit) show({ ...edit, text });
      keep(text);
    },
    close: (text: string) => {
      show(null);
      dropPullRequestEdit(key, text);
    },
    /** After a failed save. A view opened meanwhile may have dropped the copy. */
    reopen: (text: string) => {
      if (edit) show({ ...edit, text, autoFocus: true });
      if (!unsavedPullRequestEdits.has(key)) keep(text);
    },
  };
}
