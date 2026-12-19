import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import { type ScopedThreadRef } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { use, useEffect } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useThreadHtmlPreviewTheme } from "../../hooks/useHtmlRenderTheme";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useUiStateStore } from "../../uiStateStore";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { threadOpens } from "~/state/threadOpens";

interface WindowVisitTracker {
  readonly tracker: ReturnType<typeof createThreadVisitTracker>;
  readonly mountedAtom: (key: string) => Atom.Writable<boolean, boolean>;
  readonly mountCountsByRegistry: WeakMap<AtomRegistry.AtomRegistry, Map<string, number>>;
}

// A thread pop-out is viewed through its own window, so each window has its own tracker.
const threadVisitTrackers = new WeakMap<Window, WindowVisitTracker>();

// A scheduled wake can take effect without a newer server update, so the
// tracker is told when one does and can clear Woke at once.
const wakeAwareVisitShell = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    if (shell === null) return null;
    const nowMs = Date.now();
    const wokeAt = threadWokeAt(shell, { now: new Date(nowMs).toISOString() });
    const wakeAtMs = shell.snoozedUntil == null ? NaN : Date.parse(shell.snoozedUntil);
    if (wokeAt === null && wakeAtMs > nowMs) {
      const timer = setTimeout(
        () => get.refreshSelf(),
        Math.min(wakeAtMs - nowMs + 50, 2_147_483_647),
      );
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { ...shell, wokeAt };
  }).pipe(Atom.withLabel(`web-thread-visit-shell:${key}`));
});

function threadVisitTrackerFor(view: Window): WindowVisitTracker {
  const existing = threadVisitTrackers.get(view);
  if (existing) return existing;
  const isViewed = () => {
    const activity = getDocumentActivity(view);
    return activity.visible && activity.focused;
  };
  const documentViewedAtom = Atom.make((get) => {
    get.addFinalizer(subscribeDocumentActivity(() => get.setSelf(isViewed()), view));
    return isViewed();
  }).pipe(Atom.withLabel("document-viewed"));
  // AtomRegistry defers unmounted node removal to an async task, so track mounted
  // state synchronously to avoid marking late updates on an already-left thread as read.
  const mountedAtom = Atom.family((key: string) =>
    Atom.make(false).pipe(Atom.withLabel(`thread-visit-mounted:${key}`)),
  );
  const viewingByThread = Atom.family((key: string) =>
    Atom.make((get) => {
      // Read both parents unconditionally so blur does not short-circuit and drop
      // the mountedAtom dependency (which would reset it to false on GC).
      const mounted = get(mountedAtom(key));
      const viewed = get(documentViewedAtom);
      return mounted && viewed;
    }).pipe(Atom.withLabel(`thread-visit-viewing:${key}`)),
  );
  const tracker = createThreadVisitTracker({
    threadOpens,
    threadShellAtom: (ref) => wakeAwareVisitShell(threadKey(ref)),
    sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
    visit: threadEnvironment.visit,
    markLocalVisit: (ref, visitedAt) =>
      useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt),
    viewingAtom: (ref) => viewingByThread(threadKey(ref)),
  });
  const entry: WindowVisitTracker = {
    tracker,
    mountedAtom,
    mountCountsByRegistry: new WeakMap(),
  };
  threadVisitTrackers.set(view, entry);
  return entry;
}

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams. The tracker subscribes to
// it outside React, so ChatView keeps reading the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  const view = useOwnerWindow();
  const registry = use(RegistryContext);
  const { environmentId, threadId } = props.threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the visit tracker atom in AtomRegistry and clears its mounted flag synchronously on unmount
  useEffect(() => {
    const ref: ScopedThreadRef = { environmentId, threadId };
    const key = threadKey(ref);
    const entry = threadVisitTrackerFor(view);
    let counts = entry.mountCountsByRegistry.get(registry);
    if (counts === undefined) {
      counts = new Map();
      entry.mountCountsByRegistry.set(registry, counts);
    }
    counts.set(key, (counts.get(key) ?? 0) + 1);
    registry.set(entry.mountedAtom(key), true);
    const unmount = registry.mount(entry.tracker(ref));
    return () => {
      const next = (counts.get(key) ?? 1) - 1;
      if (next <= 0) {
        counts.delete(key);
        registry.set(entry.mountedAtom(key), false);
      } else {
        counts.set(key, next);
      }
      unmount();
    };
  }, [environmentId, registry, threadId, view]);
  useThreadHtmlPreviewTheme(props.threadRef);
  return null;
}
