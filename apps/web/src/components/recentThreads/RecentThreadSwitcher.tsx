import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadSearchRecency } from "@t3tools/client-runtime/state/thread-search";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { movedThreadCopyKeys } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { useRouter, type AnyRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { use, useId, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { resolveShortcutCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { isPreviewFocused } from "../../lib/previewFocus";
import { composerDraftPreview } from "../../lib/terminalContext";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { readPagePanelRef } from "../../state/pagePanel";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { environmentThreadShells } from "../../state/threads";
import {
  revealThreadPopout,
  useThreadPopoutStore,
  type ThreadPopout,
} from "../../threadPopoutStore";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../../threadRoutes";
import { textDirection } from "~/textDirection";
import { useUiStateStore } from "../../uiStateStore";
import { useProjectLookups } from "../CommandPaletteLookups";
import { ProjectFavicon } from "../ProjectFavicon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt, threadShortcutContext } from "../Sidebar.logic";
import {
  RelativeTimeLabel,
  resolveSidebarThreadStatus,
  SidebarProviderStack,
  ThreadTopStatusLabel,
  type SidebarProviderEntry,
} from "../sidebar/SidebarThreadRow";
import { CommandFooter, CommandListHeading, CommandOverlayPopup } from "../ui/command";
import { Kbd, KbdGroup } from "../ui/kbd";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  openSwitcher,
  switcherKeyEvent,
  tapTarget,
  updateSwitcher,
  type SwitcherEvent,
  type SwitcherOpen,
  type SwitcherResult,
} from "./recentThreadSwitcher.logic";
import { recentThreadList } from "./recentThreadVisits.logic";
import {
  readThreadVisits,
  recordThreadVisit,
  setRecentThreadSwitcherOpen,
} from "./recentThreadVisitsStore";

const SHOW_DELAY_MS = 200;
const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

interface SwitcherView {
  readonly open: SwitcherOpen;
  // Read once, when the switcher opens.
  readonly now: string;
  readonly popout: ThreadPopout | null;
}

type Dispatch = (event: SwitcherEvent) => void;

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

// Drafts share the list with threads. Thread keys start with their environment id, never a colon.
const DRAFT_KEY_PREFIX = ":draft:";
const draftIdOf = (key: string) =>
  key.startsWith(DRAFT_KEY_PREFIX) ? DraftId.make(key.slice(DRAFT_KEY_PREFIX.length)) : null;

const visitKeyOf = (params: Parameters<typeof resolveThreadRouteTarget>[0]) => {
  const target = resolveThreadRouteTarget(params);
  if (target === null) return null;
  return target.kind === "draft"
    ? `${DRAFT_KEY_PREFIX}${target.draftId}`
    : scopedThreadKey(target.threadRef);
};

// Closed popups can stay mounted, so only open ones count.
const MODAL_SELECTOR =
  '[data-slot="dialog-popup"][data-open],[data-slot="media-dialog-popup"][data-open],[data-slot="alert-dialog-popup"][data-open],[data-slot="sheet-popup"][data-open]';

// Window listeners added after the dispatcher's, such as the chat's while the terminal is
// focused, act on handled keys too.
function takeEvent(event: KeyboardEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function createRecentThreadSwitcher(router: AnyRouter, registry: AtomRegistry.AtomRegistry) {
  let view: SwitcherView | null = null;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseKeys: (() => void) | null = null;
  let stop: (() => void) | null = null;
  const listeners = new Set<() => void>();

  // Persisted, non-archived, non-hidden, non-moved threads (includes subagents opened in main view),
  // and visited drafts that are unsent and have content.
  const openableKeys = () => {
    const active = registry
      .get(environmentThreadShells.visibleThreadShellsAtom)
      .filter((t) => t.archivedAt === null);
    const moved = movedThreadCopyKeys(active);
    const { draftThreadsByThreadKey, draftsByThreadKey } = useComposerDraftStore.getState();
    return new Set([
      ...active
        .filter((t) => !moved.has(threadKey(scopeThreadRef(t.environmentId, t.id))))
        .map(threadKeyOf),
      ...readThreadVisits().filter((key) => {
        const draftId = draftIdOf(key);
        const session = draftId === null ? undefined : draftThreadsByThreadKey[draftId];
        return (
          draftId !== null &&
          session !== undefined &&
          session.promotedTo == null &&
          composerDraftHasUserContent(draftsByThreadKey[draftId])
        );
      }),
    ]);
  };

  const routeThreadRef = () => resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  const readShortcutContext = (popout: ThreadPopout | null) => {
    const doc = popout?.window.document ?? document;
    const ref =
      popout?.threadRef ?? routeThreadRef() ?? readPagePanelRef(router.state.location.pathname);
    return {
      ...threadShortcutContext(ref),
      terminalFocus: isTerminalFocused(doc),
      previewFocus: isPreviewFocused(doc),
      modelPickerOpen: isModelPickerOpen(doc),
    };
  };

  const recordVisit = (key: string | null) => {
    if (key !== null) recordThreadVisit(key);
  };

  const navigateTo = (key: string, fromPopout: boolean) => {
    const draftId = draftIdOf(key);
    if (draftId !== null) {
      recordVisit(key);
      if (fromPopout) void window.desktopBridge?.revealWindow();
      void router.navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draftId) });
      return;
    }
    const ref = parseScopedThreadKey(key);
    if (ref === null) return;
    recordVisit(key);
    if (revealThreadPopout(ref)) return;
    if (fromPopout) void window.desktopBridge?.revealWindow();
    void router.navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  const apply = (
    result: SwitcherResult,
    now = view?.now ?? "",
    popout: ThreadPopout | null = view?.popout ?? null,
  ) => {
    const fromPopout = popout !== null;
    view = result.state === null ? null : { open: result.state, now, popout };
    setRecentThreadSwitcherOpen(view !== null);
    for (const listener of listeners) listener();
    if (view === null) {
      clearTimeout(showTimer ?? undefined);
      showTimer = null;
      releaseKeys?.();
      releaseKeys = null;
    }
    // A thread archived or deleted, or a draft discarded, while the list was open is not opened.
    if (result.switchTo !== null && openableKeys().has(result.switchTo))
      navigateTo(result.switchTo, fromPopout);
  };

  const dispatch: Dispatch = (event) => {
    if (view !== null) apply(updateSwitcher(view.open, event));
  };

  const locationVisitKey = (location: typeof router.latestLocation) =>
    visitKeyOf(router.matchRoutes(location).at(-1)?.params ?? {});

  const mainVisitKey = (location: typeof router.latestLocation = router.latestLocation) => {
    const key = locationVisitKey(location);
    return key !== null &&
      !useThreadPopoutStore.getState().popouts.some((entry) => entry.key === key)
      ? key
      : null;
  };

  const readList = (backwards: boolean, popout: ThreadPopout | null) => {
    const { keys, ownCount } = recentThreadList(readThreadVisits(), openableKeys(), () =>
      registry.get(environmentThreadShells.liveNavigationThreadShellsAtom).map((thread) => ({
        key: threadKeyOf(thread),
        // Not `threadSearchSubject`: its cache holds one subject per shell, the palette's.
        recentUse: threadRecentUse(threadSearchRecency(thread)),
      })),
    );
    // The first row is covered unless the window is on its thread. The latest location already
    // names a switch that has not resolved yet, so a quick second tap sees where the first went.
    const covered = keys[0] !== (popout?.key ?? mainVisitKey());
    return { keys, options: { backwards, covered, ownCount } };
  };

  const onKeyDown = (event: KeyboardEvent) => {
    takeEvent(event);
    const command = resolveShortcutCommand(event, registry.get(primaryServerKeybindingsAtom), {
      matchCommand: (candidate) =>
        candidate === "thread.recent.next" || candidate === "thread.recent.previous",
      readContext: () => ({
        ...readShortcutContext(view?.popout ?? null),
        editableFocus: isEditableFocused(event.target),
      }),
    });
    const switcherEvent = switcherKeyEvent(event, command);
    if (switcherEvent !== null) dispatch(switcherEvent);
    return true;
  };

  const open = (event: KeyboardEvent, backwards: boolean, popout: ThreadPopout | null) => {
    const targetView = popout?.window ?? window;
    if (
      isCommandPaletteOpen(targetView) ||
      targetView.document.querySelector(MODAL_SELECTOR) !== null
    ) {
      return false;
    }
    takeEvent(event);
    if (view !== null) dispatch({ type: "cancel" });
    const list = readList(backwards, popout);
    // Only Ctrl is held for the list; any other binding switches at once.
    if (!event.ctrlKey) {
      const target = tapTarget(list.keys, list.options);
      if (target !== null) navigateTo(target, popout !== null);
      return;
    }
    apply(openSwitcher(list.keys, list.options), new Date().toISOString(), popout);
    if (view === null) return;
    // Capture scopes run newest first, so this one beats any a component (the composer's stash)
    // registered since mount.
    releaseKeys = registerCommands(
      {},
      { ...(popout ? { view: popout.window } : {}), capture: true, onKeyDown },
    );
    showTimer = setTimeout(() => dispatch({ type: "show" }), SHOW_DELAY_MS);
  };

  const bindWindow = (popout: ThreadPopout | null) => {
    const targetView = popout?.window ?? window;
    const disposeCommands = registerCommands(
      {
        "thread.recent.next": (event) => open(event, false, popout),
        "thread.recent.previous": (event) => open(event, true, popout),
      },
      {
        ...(popout ? { view: popout.window } : {}),
        capture: true,
        context: () => readShortcutContext(popout),
        keybindings: () => registry.get(primaryServerKeybindingsAtom),
      },
    );
    const onKeyUp = (event: KeyboardEvent) => {
      if (view?.popout === popout && event.key === "Control") dispatch({ type: "commit" });
    };
    const onFocus = () => {
      recordVisit(popout ? popout.key : mainVisitKey());
    };
    const onBlur = () => {
      if (view?.popout === popout) dispatch({ type: "cancel" });
    };
    // Once shown, the list's own backdrop takes outside presses.
    const onPointerDown = () => {
      if (view !== null && view.popout === popout && !view.open.shown) {
        dispatch({ type: "cancel" });
      }
    };
    targetView.addEventListener("keyup", onKeyUp, true);
    targetView.addEventListener("focus", onFocus);
    targetView.addEventListener("blur", onBlur);
    targetView.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      disposeCommands();
      targetView.removeEventListener("keyup", onKeyUp, true);
      targetView.removeEventListener("focus", onFocus);
      targetView.removeEventListener("blur", onBlur);
      targetView.removeEventListener("pointerdown", onPointerDown, true);
      if (view?.popout === popout) dispatch({ type: "cancel" });
    };
  };

  const start = () => {
    recordVisit(mainVisitKey());
    const popoutDisposers = new Map<ThreadPopout, () => void>();
    const syncPopouts = (popouts: ReadonlyArray<ThreadPopout>) => {
      const live = new Set(popouts);
      for (const [popout, dispose] of popoutDisposers) {
        if (live.has(popout)) continue;
        popoutDisposers.delete(popout);
        dispose();
      }
      for (const popout of popouts) {
        if (!popoutDisposers.has(popout)) popoutDisposers.set(popout, bindWindow(popout));
      }
    };
    const initialPopouts = useThreadPopoutStore.getState();
    syncPopouts(initialPopouts.popouts);
    if (initialPopouts.workingKey !== null) recordVisit(initialPopouts.workingKey);
    const disposers = [
      // onBeforeLoad counts a visit before its route resolves and still fires after redirects like /settings.
      router.subscribe("onBeforeLoad", ({ toLocation }) => recordVisit(mainVisitKey(toLocation))),
      bindWindow(null),
      useThreadPopoutStore.subscribe((next, previous) => {
        syncPopouts(next.popouts);
        if (next.workingKey !== previous.workingKey && next.workingKey !== null) {
          recordVisit(next.workingKey);
        }
      }),
    ];
    return () => {
      for (const dispose of disposers) dispose();
      for (const dispose of popoutDisposers.values()) dispose();
      popoutDisposers.clear();
      if (view !== null) dispatch({ type: "cancel" });
    };
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) stop = start();
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      stop?.();
      stop = null;
    };
  };

  return { subscribe, getSnapshot: () => view, dispatch };
}

/** With a Ctrl shortcut, a tap switches threads and a hold shows the list. */
export function RecentThreadSwitcher() {
  const router = useRouter();
  const registry = use(RegistryContext);
  const [liveRegion, setLiveRegion] = useState<HTMLElement | null>(null);
  const [switcher] = useState(() => createRecentThreadSwitcher(router, registry));
  const view = useSyncExternalStore(switcher.subscribe, switcher.getSnapshot, switcher.getSnapshot);

  const list = view?.open.shown ? (
    <RecentThreadList view={view} liveRegion={liveRegion} dispatch={switcher.dispatch} />
  ) : null;

  return (
    <>
      {/* Focus stays where it was, so the highlighted row is read out here. Mounted while closed:
          screen readers often skip a live region that arrives already holding text. */}
      <div ref={setLiveRegion} aria-live="polite" aria-atomic="true" className="sr-only" />
      {list && view?.popout
        ? createPortal(
            <OwnerWindowContext value={view.popout.window}>{list}</OwnerWindowContext>,
            view.popout.popups,
          )
        : list}
    </>
  );
}

const scrollIntoView = (node: HTMLElement | null) => node?.scrollIntoView({ block: "nearest" });

function RecentThreadList(props: {
  readonly view: SwitcherView;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { open } = props.view;
  const headingId = useId();
  const projectLookups = useProjectLookups();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const environmentMachineById = useEnvironmentMachines();
  const environmentLabelById = new Map(
    useEnvironmentIdentities().map((environment) => [environment.environmentId, environment.label]),
  );

  return (
    <div
      className="fixed inset-0 z-[130] [-webkit-app-region:no-drag]"
      onPointerDown={(event) => {
        event.preventDefault();
        props.dispatch({ type: "cancel" });
      }}
    >
      {/* Pressing on the list keeps focus where it was. */}
      <CommandOverlayPopup
        onPointerDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <div className="flex min-h-0 flex-col p-2">
          <CommandListHeading id={headingId}>
            <T>Recent threads</T>
          </CommandListHeading>
          <div
            role="listbox"
            aria-labelledby={headingId}
            className="min-h-0 overflow-y-auto overscroll-contain"
          >
            {open.order.map((key, index) => (
              <RecentThreadRow
                key={key}
                threadKey={key}
                index={index}
                view={props.view}
                projectLookups={projectLookups}
                environmentLabelById={environmentLabelById}
                environmentMachineById={environmentMachineById}
                providerEntriesByEnvironment={providerEntriesByEnvironment}
                liveRegion={props.liveRegion}
                dispatch={props.dispatch}
              />
            ))}
          </div>
        </div>
        <CommandFooter>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <KbdGroup>
              <Kbd>{isMacPlatform(navigator.platform) ? "⌃" : "Ctrl"}</Kbd>
              <span>
                <T>Release to open</T>
              </span>
            </KbdGroup>
            <KbdGroup>
              <Kbd>Esc</Kbd>
              <span>
                <T>Cancel</T>
              </span>
            </KbdGroup>
          </div>
        </CommandFooter>
      </CommandOverlayPopup>
    </div>
  );
}

function RecentThreadRow(props: {
  readonly threadKey: string;
  readonly index: number;
  readonly view: SwitcherView;
  readonly projectLookups: ReturnType<typeof useProjectLookups>;
  readonly environmentLabelById: ReadonlyMap<string, string>;
  readonly environmentMachineById: ReadonlyMap<string, EnvironmentMachineKind>;
  readonly providerEntriesByEnvironment: ReadonlyMap<
    string,
    ReadonlyMap<string, SidebarProviderEntry>
  >;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { threadKey, index, view, dispatch } = props;
  const draftId = draftIdOf(threadKey);
  const thread = useQuietThreadShell(draftId === null ? parseScopedThreadKey(threadKey) : null);
  const draft = useComposerDraftStore((store) =>
    draftId === null ? undefined : store.draftThreadsByThreadKey[draftId],
  );
  const resolve = useMessages();
  const draftText = useComposerDraftStore((store) => {
    const composer = draftId === null ? undefined : store.draftsByThreadKey[draftId];
    return composer ? composerDraftPreview(composer, resolve) : "";
  });
  const gt = useGT();
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const target = thread ?? draft;
  if (!target || (thread !== null && thread.archivedAt !== null)) return null;
  const current = index === 0 && !view.open.covered;
  const selected = index === view.open.highlight;
  const title = thread?.title ?? (draftText || gt`Unsent draft`);
  const projectKey = `${target.environmentId}:${target.projectId}`;
  const project = props.projectLookups.projectByKey.get(projectKey) ?? null;
  const environmentLabel = props.environmentLabelById.get(target.environmentId) ?? null;
  const threadStatus =
    thread &&
    resolveSidebarThreadStatus(
      thread,
      resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
      threadWokeAt(thread, { now: view.now }),
      gt,
    );
  const spoken = [
    title,
    project?.title,
    environmentLabel,
    draftText ? gt`Unsent draft` : threadStatus?.topStatus?.label,
    current ? gt({ context: "the thread you are on now" })`current` : null,
    gt`${{ position: index + 1 }} of ${{ count: view.open.order.length }}`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div
      ref={selected ? scrollIntoView : undefined}
      role="option"
      aria-selected={selected}
      aria-label={spoken}
      className="flex cursor-default select-none items-center gap-2.5 rounded-sm px-2 py-1.5 text-sm aria-selected:bg-accent aria-selected:text-accent-foreground"
      onClick={() => dispatch({ type: "choose", index })}
      // On macOS a primary click with Ctrl held, as the list is, is a context menu.
      onContextMenu={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dispatch({ type: "choose", index });
      }}
    >
      {project ? (
        <ProjectFavicon
          project={project}
          fallbackProjects={props.projectLookups.projectIconFallbacksByKey.get(projectKey) ?? []}
          className="size-4 shrink-0"
        />
      ) : null}
      <span aria-hidden="true" className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium" dir={textDirection(title)}>
            {title}
          </span>
          <span className="flex shrink-0 items-center text-muted-foreground text-xs tabular-nums">
            {thread && threadStatus?.topStatus ? (
              <ThreadTopStatusLabel
                {...threadStatus}
                topStatus={threadStatus.topStatus}
                thread={thread}
              />
            ) : current ? (
              gt({ context: "the thread you are on now" })`Current`
            ) : thread ? (
              <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
            ) : draftText ? (
              gt`Unsent draft`
            ) : null}
          </span>
        </span>
        <span className="flex h-4 min-w-0 items-center gap-1.5 text-secondary-label text-xs">
          {project ? (
            <span className="max-w-[40%] shrink-0 truncate" dir={textDirection(project.title)}>
              {project.title}
            </span>
          ) : null}
          {environmentLabel !== null ? (
            <>
              {project ? <span className="shrink-0 text-muted-foreground/70">·</span> : null}
              <EnvironmentMachineIcon
                aria-hidden
                kind={props.environmentMachineById.get(target.environmentId) ?? "server"}
                className="size-3.5 shrink-0 text-icon-muted"
              />
              <span className="min-w-0 flex-1 truncate" dir={textDirection(environmentLabel)}>
                {environmentLabel}
              </span>
            </>
          ) : (
            <span className="flex-1" />
          )}
          {thread ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              <SidebarProviderStack
                thread={thread}
                providerEntryByInstanceId={
                  props.providerEntriesByEnvironment.get(thread.environmentId) ??
                  EMPTY_PROVIDER_ENTRIES
                }
              />
            </span>
          ) : null}
        </span>
      </span>
      {selected && props.liveRegion ? createPortal(spoken, props.liveRegion) : null}
    </div>
  );
}
