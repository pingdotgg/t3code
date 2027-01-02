import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { PersistentTerminalLaunchContext } from "~/components/PersistentThreadTerminals";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const terminalLaunchContextByThreadKeyAtom = Atom.make<
  Readonly<Record<string, PersistentTerminalLaunchContext>>
>({}).pipe(Atom.keepAlive);

export function setThreadTerminalLaunchContext(
  threadRef: ScopedThreadRef,
  context: PersistentTerminalLaunchContext | null,
): void {
  const key = scopedThreadKey(threadRef);
  appAtomRegistry.update(terminalLaunchContextByThreadKeyAtom, (current) => {
    const existing = current[key] ?? null;
    if (existing === context) return current;
    if (context === null) {
      if (!(key in current)) return current;
      const next: Record<string, PersistentTerminalLaunchContext> = { ...current };
      delete next[key];
      return next;
    }
    return { ...current, [key]: context };
  });
}

export function useThreadTerminalLaunchContext(
  threadRef: ScopedThreadRef | null,
): PersistentTerminalLaunchContext | null {
  const key = threadRef ? scopedThreadKey(threadRef) : null;
  return useAtomValue(terminalLaunchContextByThreadKeyAtom, (record) =>
    key !== null ? (record[key] ?? null) : null,
  );
}
