import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";

const TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 40;

/** Resolves true once a thread this client just created, such as a fork, reaches its state. */
export async function waitForThreadShell(
  ref: ScopedThreadRef,
  ready: (thread: EnvironmentThreadShell) => boolean = () => true,
): Promise<boolean> {
  const atom = environmentThreadShells.threadShellAtom(ref);
  const read = () => {
    const thread = appAtomRegistry.get(atom);
    return thread !== null && ready(thread);
  };
  const deadline = Date.now() + TIMEOUT_MS;
  while (!read() && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
    });
  }
  return read();
}

// The detail column reuses a route's key when it switches threads, so the thread ids count too.
function shownPage() {
  const route = rootNavigationRef.isReady() ? rootNavigationRef.getCurrentRoute() : undefined;
  if (!route) return null;
  const params = route.params as { environmentId?: unknown; threadId?: unknown } | undefined;
  return JSON.stringify([route.key, route.name, params?.environmentId, params?.threadId]);
}

/** Notes the page shown now; the returned check tells whether the user is still on it. */
export function watchShownPage(): () => boolean {
  const shown = shownPage();
  return () => shown !== null && shownPage() === shown;
}
