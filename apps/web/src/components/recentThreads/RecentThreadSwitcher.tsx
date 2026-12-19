import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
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
import { SquarePenIcon } from "lucide-react";
import { use, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { resolveShortcutCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { registerCommands } from "../../shortcuts/dispatcher";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { readKnownTerminalLabel } from "../../state/terminalSessions";
import { hasPendingKeys, usePendingKeyOwners } from "../chat/pendingKeys";
import { environmentThreadShells } from "../../state/threads";
import { markdownProseDirection, textDirection } from "../../textDirection";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  isDraftThreadRoutePathname,
  isThreadRoutePathname,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { useProjectLookups } from "../CommandPaletteLookups";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import { resolveThreadLastVisitedAt, threadShortcutContext } from "../Sidebar.logic";
import {
  draftTerminalLabel,
  resolveDraftRowPreview,
  useDraftTerminalLabels,
} from "../sidebar/SidebarDraftBlock";
import {
  draftPenClassName,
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
const EMPTY_PROJECTS: ReadonlyArray<ProjectFaviconProject> = [];

interface SwitcherView {
  readonly open: SwitcherOpen;
  // Read once, when the switcher opens.
  readonly now: string;
}

type Dispatch = (event: SwitcherEvent) => void;

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

// Leading colon cannot collide with scopedThreadKey (environmentId is non-empty).
const DRAFT_VISIT_PREFIX = ":draft:";

const draftVisitKey = (draftId: DraftId) => `${DRAFT_VISIT_PREFIX}${draftId}`;

const visitKeyOf = (target: ThreadRouteTarget) =>
  target.kind === "draft" ? draftVisitKey(target.draftId) : scopedThreadKey(target.threadRef);

function parseVisitKey(key: string): ThreadRouteTarget | null {
  if (key.startsWith(DRAFT_VISIT_PREFIX)) {
    const draftId = key.slice(DRAFT_VISIT_PREFIX.length);
    return draftId.length > 0 ? { kind: "draft", draftId: DraftId.make(draftId) } : null;
  }
  const threadRef = parseScopedThreadKey(key);
  return threadRef === null ? null : { kind: "server", threadRef };
}

const isTargetPathname = (pathname: string, target: ThreadRouteTarget) =>
  target.kind === "draft"
    ? isDraftThreadRoutePathname(pathname, target.draftId)
    : isThreadRoutePathname(pathname, target.threadRef);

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

  const openableDraftSessions = () => {
    const draftStore = useComposerDraftStore.getState();
    const listed: Array<{ readonly key: string; readonly createdAt: string }> = [];
    for (const [draftKey, session] of Object.entries(draftStore.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) continue;
      if (
        composerDraftHasUserContent(draftStore.draftsByThreadKey[draftKey]) ||
        hasPendingKeys(draftKey) ||
        readKnownTerminalLabel(registry, session.environmentId, session.threadId) !== null
      ) {
        listed.push({ key: draftVisitKey(DraftId.make(draftKey)), createdAt: session.createdAt });
      }
    }
    return listed;
  };

  // Persisted, non-archived, non-hidden, non-moved threads (includes subagents opened in main view),
  // plus sidebar-visible unsent drafts.
  const openableThreadKeys = (drafts = openableDraftSessions()) => {
    const active = registry
      .get(environmentThreadShells.visibleThreadShellsAtom)
      .filter((t) => t.archivedAt === null);
    const moved = movedThreadCopyKeys(active);
    const keys = new Set(
      active
        .filter((t) => !moved.has(threadKey(scopeThreadRef(t.environmentId, t.id))))
        .map(threadKeyOf),
    );
    for (const draft of drafts) keys.add(draft.key);
    return keys;
  };

  const routeThreadRef = () => resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});

  const withPromotedDraft = (target: ThreadRouteTarget | null): ThreadRouteTarget | null => {
    if (target?.kind !== "draft") return target;
    const draftStore = useComposerDraftStore.getState();
    const promoted =
      draftStore.getDraftSession(target.draftId)?.promotedTo ??
      draftStore.getPromotedDraftRedirect(target.draftId);
    return promoted ? { kind: "server", threadRef: promoted } : target;
  };

  const routeVisitTarget = (
    params: Partial<Record<"environmentId" | "threadId" | "draftId", string | undefined>>,
  ) => withPromotedDraft(resolveThreadRouteTarget(params));

  // A draft left before its send finished keeps its visit; its thread takes that slot.
  const visitsWithPromotedDrafts = () => [
    ...new Set(
      readThreadVisits().map((key) => {
        const target = withPromotedDraft(parseVisitKey(key));
        return target === null ? key : visitKeyOf(target);
      }),
    ),
  ];

  const navigateTo = (key: string) => {
    const target = parseVisitKey(key);
    if (target === null) return;
    if (target.kind === "draft") {
      void router.navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(target.draftId),
      });
      return;
    }
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(target.threadRef),
    });
  };

  const apply = (result: SwitcherResult, now = view?.now ?? "") => {
    view = result.state === null ? null : { open: result.state, now };
    setRecentThreadSwitcherOpen(view !== null);
    for (const listener of listeners) listener();
    if (view === null) {
      clearTimeout(showTimer ?? undefined);
      showTimer = null;
      releaseKeys?.();
      releaseKeys = null;
    }
    // A thread archived or deleted, or a draft discarded or sent, while the list was open is not opened.
    if (result.switchTo !== null && openableThreadKeys().has(result.switchTo))
      navigateTo(result.switchTo);
  };

  const dispatch: Dispatch = (event) => {
    if (view !== null) apply(updateSwitcher(view.open, event));
  };

  const readList = (backwards: boolean) => {
    const drafts = openableDraftSessions();
    const { keys, ownCount } = recentThreadList(
      visitsWithPromotedDrafts(),
      openableThreadKeys(drafts),
      () => [
        ...registry.get(environmentThreadShells.liveNavigationThreadShellsAtom).map((thread) => ({
          key: threadKeyOf(thread),
          // Not `threadSearchSubject`: its cache holds one subject per shell, the palette's.
          recentUse: threadRecentUse(threadSearchRecency(thread)),
        })),
        ...drafts.map((draft) => ({
          key: draft.key,
          recentUse: Date.parse(draft.createdAt) || 0,
        })),
      ],
    );
    // The first row is covered unless the window is on its thread. The latest location already
    // names a switch that has not resolved yet, so a quick second tap sees where the first went.
    const firstTarget = keys[0] === undefined ? null : parseVisitKey(keys[0]);
    const covered =
      firstTarget === null || !isTargetPathname(router.latestLocation.pathname, firstTarget);
    return { keys, options: { backwards, covered, ownCount } };
  };

  const onKeyDown = (event: KeyboardEvent) => {
    takeEvent(event);
    const command = resolveShortcutCommand(event, registry.get(primaryServerKeybindingsAtom), {
      matchCommand: (candidate) =>
        candidate === "thread.recent.next" || candidate === "thread.recent.previous",
      readContext: () => ({
        ...threadShortcutContext(routeThreadRef()),
        editableFocus: isEditableFocused(event.target),
      }),
    });
    const switcherEvent = switcherKeyEvent(event, command);
    if (switcherEvent !== null) dispatch(switcherEvent);
    return true;
  };

  const open = (event: KeyboardEvent, backwards: boolean) => {
    if (isCommandPaletteOpen() || document.querySelector(MODAL_SELECTOR) !== null) return false;
    takeEvent(event);
    const list = readList(backwards);
    // Only Ctrl is held for the list; any other binding switches at once.
    if (!event.ctrlKey) {
      const target = tapTarget(list.keys, list.options);
      if (target !== null) navigateTo(target);
      return;
    }
    apply(openSwitcher(list.keys, list.options), new Date().toISOString());
    if (view === null) return;
    // Capture scopes run newest first, so this one beats any a component (the composer's stash)
    // registered since mount.
    releaseKeys = registerCommands({}, { capture: true, onKeyDown });
    showTimer = setTimeout(() => dispatch({ type: "show" }), SHOW_DELAY_MS);
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === "Control") dispatch({ type: "commit" });
  };
  const onBlur = () => dispatch({ type: "cancel" });
  // Once shown, the list's own backdrop takes outside presses.
  const onPointerDown = () => {
    if (view !== null && !view.open.shown) dispatch({ type: "cancel" });
  };
  const recordVisit = (target: ThreadRouteTarget | null) => {
    if (target !== null) recordThreadVisit(visitKeyOf(target));
  };

  const start = () => {
    recordVisit(routeVisitTarget(router.state.matches.at(-1)?.params ?? {}));
    const disposers = [
      // onBeforeLoad counts a visit before its route resolves and still fires after redirects like /settings.
      router.subscribe("onBeforeLoad", ({ toLocation }) =>
        recordVisit(routeVisitTarget(router.matchRoutes(toLocation).at(-1)?.params ?? {})),
      ),
      registerCommands(
        {
          "thread.recent.next": (event) => open(event, false),
          "thread.recent.previous": (event) => open(event, true),
        },
        {
          capture: true,
          context: () => threadShortcutContext(routeThreadRef()),
          keybindings: () => registry.get(primaryServerKeybindingsAtom),
        },
      ),
    ];
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      for (const dispose of disposers) dispose();
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", onPointerDown, true);
      onBlur();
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

  return (
    <>
      {/* Focus stays where it was, so the highlighted row is read out here. Mounted while closed:
          screen readers often skip a live region that arrives already holding text. */}
      <div ref={setLiveRegion} aria-live="polite" aria-atomic="true" className="sr-only" />
      {view?.open.shown ? (
        <RecentThreadList view={view} liveRegion={liveRegion} dispatch={switcher.dispatch} />
      ) : null}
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
  const draftTerminalLabels = useDraftTerminalLabels();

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
            {open.order.map((key, index) => {
              const target = parseVisitKey(key);
              if (target?.kind === "draft") {
                return (
                  <RecentDraftRow
                    key={key}
                    draftId={target.draftId}
                    index={index}
                    view={props.view}
                    projectLookups={projectLookups}
                    environmentLabelById={environmentLabelById}
                    environmentMachineById={environmentMachineById}
                    draftTerminalLabels={draftTerminalLabels}
                    liveRegion={props.liveRegion}
                    dispatch={props.dispatch}
                  />
                );
              }
              return (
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
              );
            })}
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

function RecentSwitcherRow(props: {
  readonly index: number;
  readonly selected: boolean;
  readonly spoken: string;
  readonly title: string;
  readonly titleDir?: "ltr" | "rtl" | "auto" | undefined;
  readonly topTrailing: ReactNode;
  readonly bottomTrailing?: ReactNode;
  readonly project: EnvironmentProject | null;
  readonly projectIconFallbacks: ReadonlyArray<ProjectFaviconProject>;
  readonly environmentLabel: string | null;
  readonly environmentMachineKind: EnvironmentMachineKind;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { index, selected, spoken, project, environmentLabel, dispatch } = props;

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
          fallbackProjects={props.projectIconFallbacks}
          className="size-4 shrink-0"
        />
      ) : null}
      <span aria-hidden="true" className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium" dir={props.titleDir}>
            {props.title}
          </span>
          <span className="flex shrink-0 items-center text-muted-foreground text-xs tabular-nums">
            {props.topTrailing}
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
                kind={props.environmentMachineKind}
                className="size-3.5 shrink-0 text-icon-muted"
              />
              <span className="min-w-0 flex-1 truncate" dir={textDirection(environmentLabel)}>
                {environmentLabel}
              </span>
            </>
          ) : (
            <span className="flex-1" />
          )}
          {props.bottomTrailing}
        </span>
      </span>
      {selected && props.liveRegion ? createPortal(spoken, props.liveRegion) : null}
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
  const thread = useQuietThreadShell(parseScopedThreadKey(threadKey));
  const gt = useGT();
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  if (thread === null || thread.archivedAt !== null) return null;
  const current = index === 0 && !view.open.covered;
  const projectKey = `${thread.environmentId}:${thread.projectId}`;
  const project = props.projectLookups.projectByKey.get(projectKey) ?? null;
  const environmentLabel = props.environmentLabelById.get(thread.environmentId) ?? null;
  const { status, topStatus } = resolveSidebarThreadStatus(
    thread,
    resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt),
    threadWokeAt(thread, { now: view.now }),
    gt,
  );
  const spoken = [
    thread.title,
    project?.title,
    environmentLabel,
    topStatus?.label,
    current ? gt({ context: "the thread you are on now" })`current` : null,
    gt`${{ position: index + 1 }} of ${{ count: view.open.order.length }}`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <RecentSwitcherRow
      index={index}
      selected={index === view.open.highlight}
      spoken={spoken}
      title={thread.title}
      titleDir={textDirection(thread.title)}
      topTrailing={
        topStatus ? (
          <ThreadTopStatusLabel topStatus={topStatus} status={status} thread={thread} />
        ) : current ? (
          gt({ context: "the thread you are on now" })`Current`
        ) : (
          <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
        )
      }
      bottomTrailing={
        <span className="inline-flex shrink-0 items-center gap-1">
          <SidebarProviderStack
            thread={thread}
            providerEntryByInstanceId={
              props.providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
            }
          />
        </span>
      }
      project={project}
      projectIconFallbacks={
        props.projectLookups.projectIconFallbacksByKey.get(projectKey) ?? EMPTY_PROJECTS
      }
      environmentLabel={environmentLabel}
      environmentMachineKind={props.environmentMachineById.get(thread.environmentId) ?? "server"}
      liveRegion={props.liveRegion}
      dispatch={dispatch}
    />
  );
}

function RecentDraftRow(props: {
  readonly draftId: DraftId;
  readonly index: number;
  readonly view: SwitcherView;
  readonly projectLookups: ReturnType<typeof useProjectLookups>;
  readonly environmentLabelById: ReadonlyMap<string, string>;
  readonly environmentMachineById: ReadonlyMap<string, EnvironmentMachineKind>;
  readonly draftTerminalLabels: ReadonlyMap<string, string>;
  readonly liveRegion: HTMLElement | null;
  readonly dispatch: Dispatch;
}) {
  const { draftId, index, view, dispatch } = props;
  const session = useComposerDraftStore((store) => store.draftThreadsByThreadKey[draftId] ?? null);
  const composer = useComposerDraftStore((store) => store.draftsByThreadKey[draftId] ?? null);
  const hasPendingKey = usePendingKeyOwners().has(draftId);
  const gt = useGT();
  const resolve = useMessages();
  if (session === null || session.promotedTo != null) return null;
  const fallbackLabel =
    draftTerminalLabel(session, props.draftTerminalLabels) ?? (hasPendingKey ? gt`API key` : null);
  if (!composerDraftHasUserContent(composer) && fallbackLabel === null) return null;
  const current = index === 0 && !view.open.covered;
  const projectKey = `${session.environmentId}:${session.projectId}`;
  const project = props.projectLookups.projectByKey.get(projectKey) ?? null;
  const environmentLabel = props.environmentLabelById.get(session.environmentId) ?? null;
  const preview = resolveDraftRowPreview(composer, fallbackLabel, gt, resolve);
  const spoken = [
    preview,
    project?.title,
    environmentLabel,
    gt`Unsent draft`,
    current ? gt({ context: "the thread you are on now" })`current` : null,
    gt`${{ position: index + 1 }} of ${{ count: view.open.order.length }}`,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <RecentSwitcherRow
      index={index}
      selected={index === view.open.highlight}
      spoken={spoken}
      title={preview}
      titleDir={markdownProseDirection(preview)}
      topTrailing={
        <span className="inline-flex items-center gap-1 font-medium">
          <SquarePenIcon aria-hidden className={draftPenClassName} />
          {current ? gt({ context: "the thread you are on now" })`Current` : gt`Unsent draft`}
        </span>
      }
      project={project}
      projectIconFallbacks={
        props.projectLookups.projectIconFallbacksByKey.get(projectKey) ?? EMPTY_PROJECTS
      }
      environmentLabel={environmentLabel}
      environmentMachineKind={props.environmentMachineById.get(session.environmentId) ?? "server"}
      liveRegion={props.liveRegion}
      dispatch={dispatch}
    />
  );
}
