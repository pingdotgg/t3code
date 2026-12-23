import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState, type ReactNode } from "react";

import { shellCachesReadAtom } from "../../state/shell";

// Cached shells are local reads that end in a fraction of this time; the limit keeps a failed
// read, or a list that does not lay out, from holding the launch.
export const LAUNCH_ROWS_WAIT_MS = 1_500;

/** Mounts its children once the cached rows are read, so a list has its rows in its first render. */
export function WhenShellCachesRead(props: { readonly children: ReactNode }) {
  const read = useAtomValue(shellCachesReadAtom);
  const [waitEnded, setWaitEnded] = useState(false);
  const [opened, setOpened] = useState(read);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a slow cache read must not keep the app blank
  useEffect(() => {
    if (opened) return;
    const timer = setTimeout(() => setWaitEnded(true), LAUNCH_ROWS_WAIT_MS);
    return () => clearTimeout(timer);
  }, [opened]);
  if (!opened && (read || waitEnded)) setOpened(true);
  return opened ? props.children : null;
}
