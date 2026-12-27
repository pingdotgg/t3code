import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { previewBridge } from "~/components/preview/previewBridge";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";

import { browserDefaultTabState, resolveBrowserDefaults } from "./browserDefaults";
import { stopBrowserRecording } from "./browserRecording";

interface DesktopTabLease {
  references: number;
  closeTimer: number | null;
  ready: Promise<void>;
}

const leases = new Map<string, DesktopTabLease>();
const pendingTabOperations = new Map<string, Promise<void>>();

const enqueueDesktopTabOperation = (
  tabId: string,
  operation: () => Promise<void> | void,
): Promise<void> => {
  const previous = pendingTabOperations.get(tabId);
  const pending = previous
    ? previous.catch(() => undefined).then(operation)
    : Promise.resolve(operation());
  pendingTabOperations.set(tabId, pending);
  void pending
    .finally(() => {
      if (pendingTabOperations.get(tabId) === pending) {
        pendingTabOperations.delete(tabId);
      }
    })
    .catch(() => undefined);
  return pending;
};

/** Runs after tab creation and earlier calls. */
export function withDesktopTab(tabId: string, operation: () => Promise<void>): void {
  void enqueueDesktopTabOperation(tabId, operation).catch(() => undefined);
}

/** Tabs whose DevTools were opened here; the user may have closed that window since. */
const devToolsTabs = new Map<string, { readonly threadKey: string; readonly stop: () => void }>();

function forgetDevTools(tabId: string): void {
  devToolsTabs.get(tabId)?.stop();
  devToolsTabs.delete(tabId);
}

function closeDevTools(tabId: string): void {
  forgetDevTools(tabId);
  withDesktopTab(tabId, async () => previewBridge?.closeDevTools(tabId));
}

/**
 * Settled and removed differ, so archiving a settled thread is a change of its own.
 * A missing row alone proves nothing: idle subagents are listed only while something reads them.
 */
const threadClosedAtom = (ref: ScopedThreadRef) =>
  Atom.make((get): "settled" | "removed" | null => {
    const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
    const removed =
      shell === null
        ? get(environmentShell.stateValueAtom(ref.environmentId)).removedAt.has(ref.threadId)
        : shell.archivedAt !== null;
    if (removed) return "removed";
    return shell?.settledOverride === "settled" ? "settled" : null;
  });

/** Runs when the thread is settled, archived or deleted, not when it already was. */
export function onThreadClosed(ref: ScopedThreadRef, listener: () => void): () => void {
  return appAtomRegistry.subscribe(threadClosedAtom(ref), (closed) => {
    if (closed !== null) listener();
  });
}

/** Opens the tab's DevTools until its thread or panel closes, or closes them when open. */
export async function toggleDesktopTabDevTools(
  threadRef: ScopedThreadRef,
  tabId: string,
): Promise<void> {
  if (!devToolsTabs.has(tabId)) {
    const stop = onThreadClosed(threadRef, () => closeDevTools(tabId));
    devToolsTabs.set(tabId, { threadKey: scopedThreadKey(threadRef), stop });
  }
  await previewBridge?.openDevTools(tabId);
}

export function closeThreadDevTools(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  for (const [tabId, entry] of devToolsTabs) {
    if (entry.threadKey === threadKey) closeDevTools(tabId);
  }
}

export interface AcquiredDesktopTab {
  readonly ready: Promise<void>;
  readonly release: () => void;
}

export function acquireDesktopTab(
  tabId: string,
  serverTab?: { readonly threadId: string; readonly tabId: string },
): AcquiredDesktopTab {
  const current =
    leases.get(tabId) ??
    ({
      references: 0,
      closeTimer: null,
      // Include defaults at creation to avoid painting a frame at 100%/system.
      ready: enqueueDesktopTabOperation(tabId, async () =>
        previewBridge?.createTab(tabId, {
          ...browserDefaultTabState(await resolveBrowserDefaults()),
          ...(serverTab === undefined ? {} : { serverTab }),
        }),
      ),
    } satisfies DesktopTabLease);
  if (current.closeTimer !== null) window.clearTimeout(current.closeTimer);
  current.references += 1;
  current.closeTimer = null;
  leases.set(tabId, current);

  return {
    ready: current.ready,
    release: () => {
      const lease = leases.get(tabId);
      if (!lease) return;
      lease.references = Math.max(0, lease.references - 1);
      if (lease.references > 0) return;
      lease.closeTimer = window.setTimeout(() => {
        const latest = leases.get(tabId);
        if (!latest || latest.references > 0) return;
        leases.delete(tabId);
        forgetDevTools(tabId);
        void enqueueDesktopTabOperation(tabId, async () => {
          await stopBrowserRecording(tabId).catch(() => null);
          await previewBridge?.closeTab(tabId);
        }).catch(() => undefined);
      }, 0);
    },
  };
}
