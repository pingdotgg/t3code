import {
  clearPullRequestEditsEnvironment,
  dropPullRequestEdit,
  keepPullRequestEdit,
  pullRequestEditKey,
  pullRequestEditOutdated,
  restorePullRequestEdit,
  type PullRequestEdit,
} from "@t3tools/client-runtime/pull-request-editing";
import { useRef, useState } from "react";

import { clearWhenEnvironmentRemoved } from "../../connection/environmentOwnedData.ts";

clearWhenEnvironmentRemoved(clearPullRequestEditsEnvironment);

/** The edit screen's text; a title or description outlives the screen until saved or discarded. */
export function usePullRequestEdit(input: {
  readonly environmentId: string;
  /** Null until the pull request loads. */
  readonly url: string | null;
  readonly field: "title" | "body" | "comment";
  /** The host's text, null until it loads. */
  readonly original: string | null;
}) {
  const { environmentId, url, field, original } = input;
  const key =
    field === "comment" || url === null ? null : pullRequestEditKey(environmentId, url, field);
  // Undefined until the host's text loads, since only then can a copy be compared with it.
  const [edit, setEdit] = useState<PullRequestEdit | null | undefined>(undefined);
  // The last text kept, which can be newer than the one drawn when Save or Cancel is pressed.
  const latest = useRef<string | null>(null);
  // Set once the sheet closes for good: the keyboard can still send a late correction.
  const closing = useRef(false);
  if (edit === undefined && original !== null)
    setEdit(key === null ? null : restorePullRequestEdit(key, original));
  return {
    draft: edit?.text ?? null,
    restored: edit?.restored === true,
    /** The host's newer text, to show beside an edit that started from an older one. */
    newerOriginal:
      edit && original !== null && edit.text !== original && pullRequestEditOutdated(edit, original)
        ? original
        : null,
    change: (text: string) => {
      if (original === null) return;
      const next = { base: edit?.base ?? original, text, restored: edit?.restored === true };
      setEdit(next);
      if (key === null || closing.current) return;
      latest.current = text;
      keepPullRequestEdit(key, next, original);
    },
    /** Forgets the kept copy once it is saved or discarded. `closes` if the sheet goes with it. */
    drop: (closes: boolean) => {
      closing.current = closes;
      const text = latest.current ?? edit?.text;
      if (key !== null && text !== undefined) dropPullRequestEdit(key, text);
    },
  };
}
