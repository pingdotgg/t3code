import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState, type ReactNode } from "react";

import { isLaunchSettled } from "../../lib/launchSettled";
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

/**
 * Mounts its children in a task of their own, after the cached rows are read. React Native mounts a
 * commit when its JS task ends, so this lets the UI thread mount the screen while JS renders rows.
 */
export function AfterScreenCommit(props: { readonly children: ReactNode }) {
  // Later mounts have the rows already, and an empty frame would show.
  const [opened, setOpened] = useState(isLaunchSettled);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the JS task that commits the screen before the rows render
  useEffect(() => {
    if (opened) return;
    const timer = setTimeout(() => setOpened(true), 0);
    return () => clearTimeout(timer);
  }, [opened]);
  return opened ? <WhenShellCachesRead>{props.children}</WhenShellCachesRead> : null;
}
