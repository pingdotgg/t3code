import { useAtomMount, useAtomSet } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import { type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { use, useEffect } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useThreadHtmlPreviewTheme } from "../../hooks/useHtmlRenderTheme";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useUiStateStore } from "../../uiStateStore";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { threadOpens } from "~/state/threadOpens";
import { HiddenThreadContext } from "./backgroundThread";

// A thread pop-out is viewed through its own window, so each window has its own tracker.
const threadVisitTrackers = new WeakMap<Window, ReturnType<typeof createThreadVisitTracker>>();

// The page stays mounted under the bot pane, Settings and Usage, so each view of a thread counts
// itself here while it is in sight. The thread is viewed only while one of its views is.
const shownViews = Atom.family((_key: string) => Atom.make(0));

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

function threadVisitTrackerFor(view: Window) {
  const existing = threadVisitTrackers.get(view);
  if (existing) return existing;
  const isViewed = () => {
    const activity = getDocumentActivity(view);
    return activity.visible && activity.focused;
  };
  const documentViewed = Atom.make((get) => {
    get.addFinalizer(subscribeDocumentActivity(() => get.setSelf(isViewed()), view));
    return isViewed();
  }).pipe(Atom.withLabel("document-viewed"));
  const tracker = createThreadVisitTracker({
    threadOpens,
    threadShellAtom: (ref) => wakeAwareVisitShell(threadKey(ref)),
    sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
    visit: threadEnvironment.visit,
    markLocalVisit: (ref, visitedAt) =>
      useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt),
    viewingAtom: (ref) =>
      Atom.make((get) => {
        const shown = get(shownViews(threadKey(ref))) > 0;
        return get(documentViewed) && shown;
      }),
  });
  threadVisitTrackers.set(view, tracker);
  return tracker;
}

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams. The tracker subscribes to
// it outside React, so ChatView keeps reading the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  const hidden = use(HiddenThreadContext);
  const setShownViews = useAtomSet(shownViews(threadKey(props.threadRef)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the tracker runs outside React, so it hears from here whether the page is out of sight
  useEffect(() => {
    if (hidden) return;
    setShownViews((count) => count + 1);
    return () => setShownViews((count) => count - 1);
  }, [hidden, setShownViews]);
  useAtomMount(threadVisitTrackerFor(useOwnerWindow())(props.threadRef));
  useThreadHtmlPreviewTheme(props.threadRef);
  return null;
}
