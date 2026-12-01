import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { DesktopNotchAction, DesktopNotchState } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { subscribeI18n } from "../i18n/runtime";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { buildThreadRouteParams } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { buildNotchThreads } from "./NotchPresenter.logic";
import { resolveThreadLastVisitedAt } from "./Sidebar.logic";

// Thread shells change several times a second while a run streams; the notch only needs
// to catch status changes.
const PUBLISH_DELAY_MS = 150;

/** Keeps the macOS notch in step with the threads the sidebar would flag, and answers its clicks. */
export function startNotchPresenter(registry: AtomRegistry.AtomRegistry, router: AnyRouter) {
  const bridge = window.desktopBridge;
  if (!bridge || bridge.getClientPlatform() !== "darwin") return () => {};
  let shownKeys = new Set<string>();
  let lastSent: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWatching: (() => void) | null = null;

  const send = (state: DesktopNotchState | null) => {
    const serialized = JSON.stringify(state);
    if (serialized === lastSent) return;
    lastSent = serialized;
    // Forget a failed send so the same state is sent again on the next publish.
    void bridge.setNotchState(state).catch(() => {
      if (lastSent === serialized) lastSent = null;
    });
  };

  const publish = () => {
    timer = undefined;
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const projectTitles = new Map(
      registry
        .get(environmentProjects.projectsAtom)
        .map((project) => [`${project.environmentId}:${project.id}`, project.title]),
    );
    const localVisits = useUiStateStore.getState().threadLastVisitedAtById;
    const { threads, moreCount } = buildNotchThreads(
      registry
        .get(environmentThreadShells.quietThreadShellsAtom)
        .filter(
          (thread) =>
            !isShownUnderParent(
              { environmentId: thread.environmentId, threadId: thread.id },
              thread.lineage,
              delegatedUnderParent,
            ),
        )
        .map((thread) => ({
          thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localVisits[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
          ),
          project: projectTitles.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
        })),
      (label) => m(label),
    );
    shownKeys = new Set(threads.map((thread) => `${thread.environmentId}:${thread.threadId}`));
    send(
      threads.length === 0
        ? null
        : {
            threads,
            moreCount,
            labels: { open: m(msg("Open thread")), dismiss: m(msg("Dismiss")) },
          },
    );
  };

  const schedule = () => {
    if (timer === undefined) timer = setTimeout(publish, PUBLISH_DELAY_MS);
  };

  const onAction = (action: DesktopNotchAction) => {
    // A click can land after the row left the notch; act only on what is still shown.
    if (!shownKeys.has(`${action.environmentId}:${action.threadId}`)) return;
    const ref = scopeThreadRef(action.environmentId, action.threadId);
    if (action.type === "open") {
      void bridge.revealWindow().catch(() => undefined);
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(ref),
      });
      return;
    }
    const thread = registry.get(environmentThreadShells.threadShellAtom(ref));
    if (thread === null) return;
    const visitedAt = thread.latestRun?.completedAt ?? thread.updatedAt;
    useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt);
    void runAtomCommand(
      registry,
      threadEnvironment.visit,
      { environmentId: action.environmentId, input: { threadId: action.threadId, visitedAt } },
      { reportFailure: false },
    );
  };

  const watch = () => {
    const unsubscribers = [
      registry.subscribe(environmentThreadShells.quietThreadShellsAtom, schedule),
      registry.subscribe(environmentThreadShells.delegatedUnderParentAtom, schedule),
      registry.subscribe(environmentProjects.projectsAtom, schedule),
      subscribeI18n(schedule),
      useUiStateStore.subscribe((state, previous) => {
        if (state.threadLastVisitedAtById !== previous.threadLastVisitedAtById) schedule();
      }),
      bridge.onNotchAction(onAction),
    ];
    schedule();
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      clearTimeout(timer);
      timer = undefined;
      shownKeys = new Set();
      send(null);
    };
  };

  const syncEnabled = () => {
    const enabled = getClientSettings().notchEnabled;
    if (enabled && stopWatching === null) stopWatching = watch();
    if (!enabled && stopWatching !== null) {
      stopWatching();
      stopWatching = null;
    }
  };
  const unsubscribeSettings = subscribeClientSettings(syncEnabled);
  syncEnabled();

  return () => {
    unsubscribeSettings();
    stopWatching?.();
  };
}
