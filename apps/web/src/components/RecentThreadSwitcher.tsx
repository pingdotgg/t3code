import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { useRouter, type AnyRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { MessageSquareIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { recentThreadTraversalDirectionFromCommand, resolveShortcutCommand } from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { cn } from "../lib/utils";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { deriveProviderEntriesByEnvironment, shouldShowInstanceBadge } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { isInsideConfirmation, registerCommands } from "../shortcuts/dispatcher";
import { useProjects } from "../state/entities";
import { useEnvironmentProviders } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { primaryServerKeybindingsAtom } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { ProjectFavicon } from "./ProjectFavicon";
import { threadShortcutContext } from "./Sidebar.logic";
import {
  buildRecentThreadItems,
  hasHeldPrimaryModifier,
  isHoldModifierReleased,
  RECENT_THREAD_SWITCHER_REVEAL_DELAY_MS,
  recordRecentThreadVisit,
  resolveThreadCandidateOpenedAt,
  revealRecentThreadSwitcher,
  startRecentThreadSwitcher,
  stepRecentThreadSwitcher,
  type RecentThreadCandidate,
  type RecentThreadDirection,
  type RecentThreadEntry,
  type RecentThreadSwitcherSession,
} from "./RecentThreadSwitcher.logic";

const MODIFIER_KEYS = new Set(["Alt", "Control", "Meta", "Shift"]);

function readOpenThreadKey(router: AnyRouter): string | null {
  const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draft =
    target?.kind === "draft"
      ? useComposerDraftStore.getState().getDraftSession(target.draftId)
      : null;
  const ref = resolveActiveThreadRouteRef(target, draft);
  return ref === null ? null : scopedThreadKey(ref);
}

function readRouteShortcutContext(router: AnyRouter, target: EventTarget | null) {
  const routeThreadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  return {
    ...threadShortcutContext(routeThreadRef),
    editableFocus: isEditableFocused(target),
    usagePageOpen: router.state.location.pathname === "/usage",
  };
}

function readRecentThreadCandidates(): RecentThreadCandidate[] {
  const shells = appAtomRegistry.get(environmentThreadShells.visibleThreadShellsAtom);
  const delegatedUnderParent = appAtomRegistry.get(
    environmentThreadShells.delegatedUnderParentAtom,
  );
  const candidates: RecentThreadCandidate[] = [];
  for (const thread of shells) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (
      isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegatedUnderParent,
      )
    ) {
      continue;
    }
    const updatedAt = Date.parse(thread.updatedAt);
    candidates.push({
      key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      environmentId: thread.environmentId,
      threadId: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      providerInstanceId: thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId,
      openedAt: resolveThreadCandidateOpenedAt(thread),
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
    });
  }
  return candidates;
}

interface RecentThreadSwitcherController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => RecentThreadSwitcherSession | null;
  readonly attach: (router: AnyRouter) => () => void;
  readonly selectIndex: (index: number) => void;
  readonly commitIndex: (index: number) => void;
}

function createRecentThreadSwitcherController(): RecentThreadSwitcherController {
  const listeners = new Set<() => void>();
  let session: RecentThreadSwitcherSession | null = null;
  let visitHistory: readonly string[] = [];
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRouter: AnyRouter | null = null;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const clearRevealTimer = () => {
    if (revealTimer === undefined) return;
    clearTimeout(revealTimer);
    revealTimer = undefined;
  };

  const setSession = (next: RecentThreadSwitcherSession | null) => {
    if (session === next) return;
    session = next;
    notify();
  };

  const cancel = () => {
    clearRevealTimer();
    setSession(null);
  };

  const recordCurrentRouteVisit = (router: AnyRouter) => {
    // Wait until a hold session finishes before mutating MRU order.
    if (session !== null) return;
    const openKey = readOpenThreadKey(router);
    if (openKey !== null) {
      visitHistory = recordRecentThreadVisit(visitHistory, openKey);
    }
  };

  const navigateToEntry = (router: AnyRouter, entry: RecentThreadEntry) => {
    const currentKey = readOpenThreadKey(router);
    if (currentKey !== null && currentKey !== entry.key) {
      visitHistory = recordRecentThreadVisit(visitHistory, currentKey);
    }
    visitHistory = recordRecentThreadVisit(visitHistory, entry.key);
    if (currentKey === entry.key) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(entry.environmentId, entry.threadId)),
    });
  };

  const commitSelected = (indexOverride?: number) => {
    const currentSession = session;
    const router = activeRouter;
    cancel();
    if (!currentSession || !router) return;
    const entry = currentSession.items[indexOverride ?? currentSession.selectedIndex];
    if (entry) navigateToEntry(router, entry);
  };

  const stepActiveSession = (
    currentSession: RecentThreadSwitcherSession,
    direction: RecentThreadDirection,
    repeat: boolean,
  ) => {
    // Ignore key repeat before the HUD reveals so a slightly slow quick tap never overshoots.
    if (repeat && !currentSession.visible) return;
    clearRevealTimer();
    setSession(stepRecentThreadSwitcher(currentSession, direction));
  };

  const resolveActiveSessionDirection = (
    event: KeyboardEvent,
    currentSession: RecentThreadSwitcherSession,
    commandDirection: RecentThreadDirection | null,
  ): RecentThreadDirection | null => {
    if (commandDirection !== null) return commandDirection;
    if (event.key === "Tab") return event.shiftKey ? "previous" : "next";
    if (!currentSession.visible) return null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") return "next";
    if (event.key === "ArrowUp" || event.key === "ArrowLeft") return "previous";
    return null;
  };

  const attach = (router: AnyRouter) => {
    activeRouter = router;
    recordCurrentRouteVisit(router);

    const unregisterCommands = registerCommands(
      {},
      {
        capture: true,
        onKeyDown: (event) => {
          if (event.isComposing) return false;
          const command = resolveShortcutCommand(
            event,
            appAtomRegistry.get(primaryServerKeybindingsAtom),
            { context: readRouteShortcutContext(router, event.target) },
          );
          const commandDirection = recentThreadTraversalDirectionFromCommand(command);

          if (session !== null) {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancel();
              return true;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              commitSelected();
              return true;
            }
            const direction = resolveActiveSessionDirection(event, session, commandDirection);
            if (direction !== null) {
              event.preventDefault();
              event.stopPropagation();
              stepActiveSession(session, direction, event.repeat);
              return true;
            }
            if (MODIFIER_KEYS.has(event.key)) return false;
            cancel();
            return false;
          }

          if (commandDirection === null || event.repeat) return false;
          if (isCommandPaletteOpen() || isModelPickerOpen() || isInsideConfirmation(event.target)) {
            return false;
          }

          const currentThreadKey = readOpenThreadKey(router);
          const items = buildRecentThreadItems({
            threads: readRecentThreadCandidates(),
            visitHistory,
            currentThreadKey,
          });
          const holdModifiers = {
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            altKey: event.altKey,
          };
          const nextSession = startRecentThreadSwitcher({
            items,
            currentThreadKey,
            direction: commandDirection,
            holdModifiers,
          });
          if (nextSession === null) return false;

          event.preventDefault();
          event.stopPropagation();

          if (!hasHeldPrimaryModifier(holdModifiers)) {
            const target = nextSession.items[nextSession.selectedIndex];
            if (target) navigateToEntry(router, target);
            return true;
          }

          setSession(nextSession);
          revealTimer = setTimeout(() => {
            revealTimer = undefined;
            if (session !== null) {
              setSession(revealRecentThreadSwitcher(session));
            }
          }, RECENT_THREAD_SWITCHER_REVEAL_DELAY_MS);
          return true;
        },
      },
    );

    const onKeyUp = (event: KeyboardEvent) => {
      if (session === null) return;
      if (!isHoldModifierReleased(session.holdModifiers, event)) return;
      commitSelected();
    };

    const onBlur = () => {
      if (session !== null) cancel();
    };

    const unsubscribeRoute = router.subscribe("onResolved", () => recordCurrentRouteVisit(router));
    const unsubscribeDrafts = useComposerDraftStore.subscribe(() =>
      recordCurrentRouteVisit(router),
    );
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);

    return () => {
      unregisterCommands();
      unsubscribeRoute();
      unsubscribeDrafts();
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      cancel();
      if (activeRouter === router) activeRouter = null;
    };
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => session,
    attach,
    selectIndex: (index) => {
      if (session === null || index < 0 || index >= session.items.length) return;
      if (session.selectedIndex === index) return;
      setSession({ ...session, selectedIndex: index });
    },
    commitIndex: (index) => {
      commitSelected(index);
    },
  };
}

function RecentThreadSwitcherOverlay({
  session,
  onSelectIndex,
  onCommitIndex,
}: {
  readonly session: RecentThreadSwitcherSession;
  readonly onSelectIndex: (index: number) => void;
  readonly onCommitIndex: (index: number) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );
  const providerEntriesByEnvironment = deriveProviderEntriesByEnvironment(
    [...providersByEnvironment].map(([environmentId, providers]) => {
      const settings = serverConfigs.get(environmentId)?.settings;
      return settings === undefined
        ? ([environmentId, providers] as const)
        : ([environmentId, providers, settings] as const);
    }),
  );
  const selectedItem = session.items[session.selectedIndex];

  return (
    <div className="pointer-events-none fixed inset-0 z-100 flex items-center justify-center p-4">
      <div
        role="listbox"
        aria-label={gt("Recent threads")}
        aria-activedescendant={
          selectedItem ? `recent-thread-option-${session.selectedIndex}` : undefined
        }
        data-testid="recent-thread-switcher"
        className="dropdown-glass pointer-events-auto flex w-full max-w-md flex-col gap-0.5 rounded-2xl p-1.5 text-popover-foreground shadow-xl shadow-black/25"
      >
        {session.items.map((item, index) => {
          const selected = index === session.selectedIndex;
          const project = projectByKey.get(`${item.environmentId}:${item.projectId}`);
          const environmentProviders = providerEntriesByEnvironment.get(item.environmentId);
          const providerEntry = environmentProviders?.get(item.providerInstanceId) ?? null;
          const showInstanceBadge =
            providerEntry !== null &&
            environmentProviders !== undefined &&
            shouldShowInstanceBadge(providerEntry, environmentProviders.values());
          const displayTitle = item.title.trim() || gt("New thread");
          return (
            <button
              key={item.key}
              id={`recent-thread-option-${index}`}
              type="button"
              role="option"
              aria-selected={selected}
              data-selected={selected ? "true" : "false"}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors outline-none",
                selected
                  ? "bg-accent text-accent-foreground"
                  : "text-foreground/80 hover:bg-accent/50",
              )}
              onMouseEnter={() => onSelectIndex(index)}
              onMouseDown={(event) => {
                event.preventDefault();
                onCommitIndex(index);
              }}
            >
              {project ? (
                <ProjectFavicon project={project} className="size-4 shrink-0" />
              ) : (
                <MessageSquareIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
              )}
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{displayTitle}</span>
              {project && !project.isScratch ? (
                <span className="max-w-32 shrink-0 truncate text-xs text-muted-foreground">
                  {project.title}
                </span>
              ) : null}
              {providerEntry ? (
                <span
                  className="inline-flex shrink-0 items-center"
                  data-provider-driver={providerEntry.driverKind}
                >
                  <ProviderInstanceIcon
                    driverKind={providerEntry.driverKind}
                    displayName={providerEntry.displayName}
                    accentColor={providerEntry.accentColor}
                    acpRegistryAgentId={providerEntry.acpRegistryAgentId}
                    acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                    showBadge={showInstanceBadge}
                    size="compact"
                    className="z-auto"
                    iconClassName={selected ? "opacity-100" : "opacity-75"}
                    indicatorBackground="var(--popover)"
                  />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Arc-style MRU thread switcher: a quick Ctrl+Tab jumps straight to the
 * previously opened thread; holding Ctrl reveals the recent threads HUD.
 */
export function RecentThreadSwitcher() {
  const router = useRouter();
  const [controller] = useState(createRecentThreadSwitcherController);
  const session = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to router navigation and global keyboard/blur events for the MRU switcher
  useEffect(() => controller.attach(router), [controller, router]);

  if (session === null || !session.visible) return null;

  return (
    <RecentThreadSwitcherOverlay
      session={session}
      onSelectIndex={controller.selectIndex}
      onCommitIndex={controller.commitIndex}
    />
  );
}
