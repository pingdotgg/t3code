import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type OrchestrationV2ThreadFamily,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { linkOptions, useNavigate, useParams, useRouter } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { useMessages, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { useClosedViewStore } from "../closedViewStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { effectiveShortcutsForCommand, resolveShortcutCommand } from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { onNavigationBlocked } from "../lib/navigationBlockers";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import {
  planNextReopen,
  pullRequestsSearchForRestore,
  reopenClosedView,
} from "../reopenClosedView";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  REQUIREMENTS_PANEL_REF,
  selectActiveRightPanel,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { blockConfirmationShortcut } from "../shortcuts/dispatcher";
import { serverEnvironment } from "../state/server";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readThreadShell } from "../state/entities";
import { previewEnvironment } from "../state/preview";
import { primaryServerKeybindingsAtom } from "../state/server";
import { environmentShell } from "../state/shell";
import { threadFamilies } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { toastManager } from "./ui/toast";
import { readIssueListPreferences } from "./issue/issueListPreferences";
import {
  patchRequirementsSearch,
  requirementSelection,
  requirementsSearchFromIssuesSearch,
  type RequirementSearchPatch,
} from "./requirements/requirementPanelSearch";
import { resolveRequirementsDestinationNow } from "../lib/requirementsRoute";
import { readPullRequestListPreferences } from "./pullRequest/pullRequestListPreferences";
import { readWorkflowEnvironmentIds } from "./workflows/useWorkflowEnvironmentIds";

declare module "@tanstack/react-router" {
  interface HistoryState {
    reopenedViewId?: string;
  }
}

const PREVIEW_FORWARDED_COMMANDS = [
  "workspace.focusNext",
  "workspace.focusPrevious",
  "sidebar.toggle",
  "rightPanel.toggle",
  "rightPanel.toggleMaximized",
  "rightPanel.new",
  "rightPanel.close",
  "thread.copyReference",
  "preview.focusUrl",
  "preview.zoomIn",
  "preview.zoomOut",
  "preview.resetZoom",
  "preview.find",
] as const;

const isGlobalPullRequests = (ref: ScopedThreadRef) =>
  scopedThreadKey(ref) === scopedThreadKey(PULL_REQUESTS_PANEL_REF);
const isGlobalIssues = (ref: ScopedThreadRef) =>
  scopedThreadKey(ref) === scopedThreadKey(ISSUES_PANEL_REF);
const isGlobalRequirements = (ref: ScopedThreadRef) =>
  scopedThreadKey(ref) === scopedThreadKey(REQUIREMENTS_PANEL_REF);

/** The runs the Workflows page can open, or null when the list does not arrive. */
const readWorkflowRunIds = (environmentId: EnvironmentId) =>
  Effect.runPromise(
    AtomRegistry.getResult(
      appAtomRegistry,
      serverEnvironment.workflowsLive({ environmentId, input: {} }),
    ).pipe(
      Effect.map((snapshot) => new Set(snapshot.runs.map((run) => run.runId))),
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );

/** The thread's family, which has rows the shell leaves out, or null when it does not arrive. */
const readThreadFamily = (ref: ScopedThreadRef) =>
  Effect.runPromise(
    AtomRegistry.getResult(
      appAtomRegistry,
      threadFamilies.familyAtom(ref.environmentId, ref.threadId),
      { suspendOnWaiting: true },
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );

type OwnerFamilies = ReadonlyMap<string, OrchestrationV2ThreadFamily | null>;
const familyRow = (families: OwnerFamilies, ref: ScopedThreadRef) =>
  families.get(scopedThreadKey(ref))?.threads.find((row) => row.id === ref.threadId) ?? null;

export function ReopenClosedViewShortcut() {
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const params = useParams({ strict: false });
  const target = resolveThreadRouteTarget(params);
  const draft = useComposerDraftStore((state) =>
    target?.kind === "draft" ? state.getDraftSession(target.draftId) : null,
  );
  const threadRef =
    target?.kind === "server"
      ? target.threadRef
      : draft
        ? (draft.promotedTo ?? scopeThreadRef(draft.environmentId, draft.threadId))
        : null;
  const terminalOpen = useTerminalUiStateStore(
    (state) =>
      selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalOpen,
  );
  const previewOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, threadRef) === "preview",
  );
  const rightPanelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).isOpen,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const hasHistory = useClosedViewStore((state) => state.entries.length > 0);
  const openPreview = useAtomCommand(previewEnvironment.open);
  const pending = useRef(Promise.resolve());
  type ReopenNavigation = { location: typeof router.history.location };
  const reopenNavigation = useRef<ReopenNavigation | null>(null);

  /** Plans from live state, limited to the history this press started with. */
  const planReopen = (
    requested: ReadonlySet<string>,
    workflowRunIds: ReadonlyMap<EnvironmentId, ReadonlySet<string> | null>,
    ownerFamilies: OwnerFamilies,
  ) => {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const drafts = useComposerDraftStore.getState();
    const panelsByThread = useRightPanelStore.getState().byThreadKey;
    const entries = useClosedViewStore
      .getState()
      .entries.filter((entry) => requested.has(entry.id));
    return planNextReopen(entries, (entry) => {
      const ref = entry.threadRef;
      const panel = selectThreadRightPanelState(panelsByThread, ref);
      if (entry.kind === "panel-tab" && entry.surface.kind === "workflow-run") {
        const id = EnvironmentId.make(entry.surface.environmentId);
        return {
          environmentKnown: !catalog.isReady || catalog.entries.has(id),
          catalogReady: catalog.isReady,
          ownerExists: readWorkflowEnvironmentIds().includes(id),
          // History retention removes runs, and the page could only say this one is not here.
          // A run list that failed to load leaves the run unverified, so it is skipped but kept.
          sideChatExists: workflowRunIds.has(id)
            ? (workflowRunIds.get(id)?.has(entry.surface.runId) ?? false)
            : true,
          shellLive: appAtomRegistry.get(environmentShell.stateValueAtom(id)).status === "live",
          panel,
        };
      }
      if (isGlobalPullRequests(ref) || isGlobalIssues(ref) || isGlobalRequirements(ref)) {
        return {
          environmentKnown: true,
          catalogReady: true,
          ownerExists: true,
          sideChatExists: true,
          shellLive: true,
          panel,
        };
      }
      const shellLive =
        appAtomRegistry.get(environmentShell.stateValueAtom(ref.environmentId)).status === "live";
      return {
        environmentKnown: catalog.entries.has(ref.environmentId),
        catalogReady: catalog.isReady,
        ownerExists:
          readThreadShell(ref) !== null ||
          drafts.getDraftThreadByRef(ref) !== null ||
          // The shell leaves older settled threads out. An owner it does not list counts until
          // its family read, done before restoring, says whether the thread is there.
          (ownerFamilies.has(scopedThreadKey(ref))
            ? familyRow(ownerFamilies, ref) !== null
            : shellLive),
        sideChatExists:
          entry.kind !== "panel-tab" ||
          entry.surface.kind !== "thread" ||
          readThreadShell(scopeThreadRef(ref.environmentId, entry.surface.threadId)) !== null ||
          // The shell leaves idle subagents out, so one it does not list may still exist.
          appAtomRegistry.get(serverEnvironment.configValueAtom(ref.environmentId))
            ?.shellThreadFamilies === true,
        shellLive,
        panel,
      };
    });
  };

  const reopenNext = useEffectEvent(async (request: ReopenNavigation) => {
    const requested = new Set(useClosedViewStore.getState().entries.map((entry) => entry.id));
    const workflowRunIds = new Map<EnvironmentId, ReadonlySet<string> | null>();
    const ownerFamilies = new Map<string, OrchestrationV2ThreadFamily | null>();
    let plan = planReopen(requested, workflowRunIds, ownerFamilies);
    while (plan.restore) {
      const restore = plan.restore;
      // Only a workflow run about to be restored needs its environment's run list.
      if (restore.kind === "panel-tab" && restore.surface.kind === "workflow-run") {
        const id = EnvironmentId.make(restore.surface.environmentId);
        if (workflowRunIds.has(id)) break;
        if (appAtomRegistry.get(environmentShell.stateValueAtom(id)).status !== "live") break;
        workflowRunIds.set(id, await readWorkflowRunIds(id));
      } else {
        // Only an owner about to be restored that the shell does not list needs its family read.
        const ref = restore.threadRef;
        const key = scopedThreadKey(ref);
        if (
          isGlobalPullRequests(ref) ||
          isGlobalIssues(ref) ||
          ownerFamilies.has(key) ||
          readThreadShell(ref) !== null ||
          useComposerDraftStore.getState().getDraftThreadByRef(ref) !== null
        )
          break;
        ownerFamilies.set(key, await readThreadFamily(ref));
      }
      plan = planReopen(requested, workflowRunIds, ownerFamilies);
    }
    const { drop, restore } = plan;
    for (const entry of drop) useClosedViewStore.getState().remove(entry.id);
    if (!restore) {
      if ([...workflowRunIds.values(), ...ownerFamilies.values()].includes(null)) {
        toastManager.add({ type: "error", title: gt`Could not reopen view` });
      }
      return;
    }
    const drafts = useComposerDraftStore.getState();
    const ref = restore.threadRef;
    const globalPullRequests = isGlobalPullRequests(ref);
    const globalIssues = isGlobalIssues(ref);
    const globalRequirements = isGlobalRequirements(ref);
    const workflowRun =
      restore.kind === "panel-tab" && restore.surface.kind === "workflow-run"
        ? restore.surface
        : null;
    const thread =
      globalPullRequests || globalIssues || globalRequirements || workflowRun
        ? null
        : readThreadShell(ref);
    if (!workflowRun) {
      const owner = thread ?? drafts.getDraftThreadByRef(ref) ?? familyRow(ownerFamilies, ref);
      const project = owner
        ? readProject(scopeProjectRef(ref.environmentId, owner.projectId))
        : null;
      if (
        !(await reopenClosedView(restore, { openPreview, workspaceAvailable: project !== null }))
      ) {
        useClosedViewStore.getState().defer(restore.id);
        return;
      }
      useClosedViewStore.getState().remove(restore.id);
    }
    // Workflows need a navigation to restore. Leave the entry for the next press
    // if the user has already moved elsewhere.
    if (router.history.location !== request.location) return;

    let destination;
    if (workflowRun) {
      // The Workflows route opens the panel for the run it names.
      destination = linkOptions({
        to: "/workflows",
        search: { env: workflowRun.environmentId, run: workflowRun.runId },
      });
    } else if (globalPullRequests) {
      const selected = selectSelectedRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        ref,
      );
      destination = linkOptions({
        to: "/pull-requests",
        search: pullRequestsSearchForRestore(readPullRequestListPreferences(), selected),
      });
    } else if (globalIssues) {
      const selected = selectSelectedRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        ref,
      );
      const target = resolveRequirementsDestinationNow(
        patchRequirementsSearch(
          requirementsSearchFromIssuesSearch(readIssueListPreferences()),
          requirementSelection(selected),
        ),
      );
      destination = linkOptions(
        target.to === "/bot"
          ? { to: "/bot", search: target.search }
          : { to: "/requirements", search: target.search },
      );
    } else if (globalRequirements) {
      const selected = selectSelectedRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        ref,
      );
      const selection = requirementSelection(selected);
      const probe = resolveRequirementsDestinationNow({});
      if (probe.to === "/bot") {
        const { pathname, search } = router.state.location;
        const previous =
          pathname === "/requirements" || pathname === "/bot"
            ? (search as RequirementSearchPatch)
            : ({} as RequirementSearchPatch);
        const target = resolveRequirementsDestinationNow(
          patchRequirementsSearch(previous, selection),
        );
        destination = linkOptions(
          target.to === "/bot"
            ? { to: "/bot", search: target.search }
            : { to: "/requirements", search: target.search },
        );
      } else {
        // The board keeps the reader's filters; TanStack supplies the previous search.
        destination = linkOptions({
          to: "/requirements",
          search: (previous: unknown) =>
            patchRequirementsSearch(previous as RequirementSearchPatch, selection),
        });
      }
    } else {
      const draftId = thread === null ? drafts.getDraftIdByRef(ref) : null;
      destination =
        draftId !== null
          ? linkOptions({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draftId) })
          : linkOptions({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    }

    const { history } = router;
    const consumeWorkflowRun = () => {
      if (
        workflowRun &&
        readWorkflowEnvironmentIds().includes(EnvironmentId.make(workflowRun.environmentId))
      ) {
        useClosedViewStore.getState().remove(restore.id);
      }
    };
    if (router.buildLocation(destination).publicHref === history.location.href) {
      const { reopenedViewId } = history.location.state;
      await navigate({ ...destination, state: reopenedViewId ? { reopenedViewId } : {} });
      consumeWorkflowRun();
      return;
    }

    // An allowing blocker can defer the commit. Only the reopen's first history hop extends the queue.
    const unsubscribe = history.subscribe(({ location, action }) => {
      if (location === request.location) return;
      unsubscribe();
      if (action.type === "PUSH" && location.state.reopenedViewId === restore.id) {
        request.location = location;
        // The workflow run is reopened by navigation, which an unsaved draft can block.
        consumeWorkflowRun();
      }
    });
    // TanStack leaves navigate pending when a history blocker declines the push.
    const canceled = Promise.withResolvers<void>();
    const unsubscribeBlocked = onNavigationBlocked(history, (state) => {
      if (state.reopenedViewId === restore.id) canceled.resolve();
    });
    const stopWatching = () => {
      unsubscribeBlocked();
      unsubscribe();
    };
    try {
      await Promise.race([
        navigate({ ...destination, state: { reopenedViewId: restore.id } }),
        canceled.promise,
      ]);
    } catch (error) {
      stopWatching();
      throw error;
    }
    stopWatching();
  });

  const enqueueReopen = useEffectEvent(() => {
    const location = router.history.location;
    const previous = reopenNavigation.current;
    const request = previous?.location === location ? previous : { location };
    reopenNavigation.current = request;
    pending.current = pending.current
      .then(() => reopenNext(request))
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not reopen view`,
          description: thrownErrorMessage(error, m) ?? String(error),
        });
      });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window keydown and the desktop menu action for the reopen closed view shortcut
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        isCommandPaletteOpen() ||
        useClosedViewStore.getState().entries.length === 0 ||
        (event.target instanceof HTMLElement && event.target.closest("[data-keybinding-capture]"))
      )
        return;
      const command = resolveShortcutCommand(event, keybindings, {
        matchCommand: (candidate) => candidate === "view.reopenClosed",
        readContext: () => ({
          terminalFocus: isTerminalFocused(),
          terminalOpen,
          previewFocus: isPreviewFocused(),
          previewOpen,
          rightPanelOpen,
          editableFocus: isEditableFocused(event.target),
          modelPickerOpen: isModelPickerOpen(),
        }),
      });
      if (command !== "view.reopenClosed") return;
      if (blockConfirmationShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) enqueueReopen();
    };
    window.addEventListener("keydown", onKeyDown, true);
    const unsubscribe = window.desktopBridge?.onMenuAction((action) => {
      if (action === "view.reopenClosed" && !isCommandPaletteOpen()) enqueueReopen();
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unsubscribe?.();
    };
  }, [keybindings, previewOpen, rightPanelOpen, terminalOpen]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers forwarded shortcut chords with the desktop preview bridge and clears them on cleanup
  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;
    const options = {
      context: {
        previewFocus: true,
        previewOpen: true,
        rightPanelOpen: true,
        terminalFocus: false,
        terminalOpen,
        editableFocus: false,
        modelPickerOpen: false,
        isDesktop: true,
        isWeb: false,
      },
    };
    // Guest browser processes miss app keydown listeners; desktop forwards the chords as menu actions.
    const commands = [
      ...(hasHistory ? (["view.reopenClosed"] as const) : []),
      ...PREVIEW_FORWARDED_COMMANDS,
    ];
    void preview
      .setForwardedShortcuts(
        commands.flatMap((command) =>
          effectiveShortcutsForCommand(keybindings, command, options).map((shortcut) => ({
            command,
            shortcut,
          })),
        ),
      )
      .catch(() => undefined);
    return () => {
      void preview.setForwardedShortcuts([]).catch(() => undefined);
    };
  }, [hasHistory, keybindings, terminalOpen]);

  return null;
}
