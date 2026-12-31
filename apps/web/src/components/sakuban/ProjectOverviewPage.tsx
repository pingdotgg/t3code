import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  buildProjectOverviewModel,
  indexThreadsBySection,
  resolveProjectCheckouts,
} from "@t3tools/client-runtime/sakuban";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  getChildren,
  getSection,
  resolveStoredRef,
  type RunScope,
  type Section,
} from "@t3tools/shared/sakuban";
import { useBlocker, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import {
  ArrowLeftIcon,
  Columns3Icon,
  FileTextIcon,
  FolderTreeIcon,
  GitBranchIcon,
  PlusIcon,
  Redo2Icon,
  SettingsIcon,
  Undo2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { SidebarInset, useSidebar } from "~/components/ui/sidebar";
import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { isMacPlatform } from "~/lib/utils";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { useEnvironments } from "~/state/environments";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { sakubanEnvironment, sakubanProjectThreadsAtom } from "~/state/sakuban";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { GeminiOverviewHub } from "./GeminiOverviewHub";
import { SakubanAuxPanel } from "./SakubanAuxPanel";
import { SakubanCardFooter } from "./SakubanCardFooter";
import { SakubanCheckoutPicker } from "./SakubanCheckoutPicker";
import { SakubanColumnsCanvas } from "./SakubanColumnsCanvas";
import { SakubanCompareView } from "./SakubanCompareView";
import {
  SakubanHistoryPanel,
  SakubanProposalsPanel,
  SakubanSpecChangePanel,
} from "./SakubanDialogs";
import { SakubanDocumentView } from "./SakubanDocumentView";
import { SakubanEmptySpecCard } from "./SakubanEmptySpecCard";
import { isEditableTarget } from "./sakubanKeys";
import { SakubanLaunchPopover } from "./SakubanLaunchPopover";
import { SakubanSearchInput } from "./SakubanSearchInput";
import { SakubanSectionMeta } from "./SakubanSectionMeta";
import { SakubanSpecBrowser } from "./SakubanSpecBrowser";
import { useSakubanLaunch } from "./useSakubanLaunch";
import { useSakubanWorkspace } from "./useSakubanWorkspace";

type SakubanPageView = "overview" | "board";
type SakubanBoardMode = "columns" | "document" | "compare";
type SakubanAuxPanelState =
  | { readonly kind: "run"; readonly scopeKey: string }
  | { readonly kind: "spec-diff"; readonly scopeKey: string; readonly threadId: ThreadId }
  | { readonly kind: "proposals"; readonly scopeKey: string; readonly threadId: ThreadId }
  | { readonly kind: "history"; readonly scopeKey: string };

const NO_PROJECT_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(
  Atom.withLabel("sakuban:no-project-threads"),
);

const FALSE_ATOM = Atom.make(false).pipe(Atom.withLabel("sakuban:permission-false"));

function hasVisibleBlockingOverlay(doc: Document): boolean {
  const candidates = doc.querySelectorAll<HTMLElement>(
    '[role="dialog"], [role="alertdialog"], [role="menu"]',
  );
  for (const el of candidates) {
    if (
      el.closest('[data-slot^="toast"]') !== null ||
      el.hasAttribute("hidden") ||
      el.getAttribute("aria-hidden") === "true" ||
      el.hasAttribute("data-closed") ||
      el.dataset.state === "closed"
    ) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return true;
  }
  return false;
}

export function ProjectOverviewPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const sidebar = useSidebar();
  const { projectKey } = useParams({ from: "/_chat/projects/$projectKey" });
  const search = useSearch({ from: "/_chat/projects/$projectKey" });

  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const preferredEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);

  const environmentLabelById = new Map<EnvironmentId, string>(
    environments.map((env) => [env.environmentId, env.label]),
  );

  const resolved = resolveProjectCheckouts({
    projectKey,
    projects,
    groupingSettings,
    preferredEnvironmentId,
    requestedEnvironmentId: search.env,
    requestedProjectId: search.project,
    environmentLabelById,
  });

  const activeProject = resolved.active;
  const environmentId = activeProject?.environmentId ?? null;
  const projectId = activeProject?.id ?? null;
  const scopeKey = `${environmentId ?? ""}:${projectId ?? ""}`;

  const canWrite = useAtomValue(
    environmentId !== null
      ? sakubanEnvironment.writeChapter.permissionAtom(environmentId)
      : FALSE_ATOM,
  );
  const canPrepareLaunch = useAtomValue(
    environmentId !== null
      ? sakubanEnvironment.prepareLaunch.permissionAtom(environmentId)
      : FALSE_ATOM,
  );
  const canLaunchThread = useAtomValue(
    environmentId !== null
      ? sakubanEnvironment.launchThread.permissionAtom(environmentId)
      : FALSE_ATOM,
  );
  const canLaunch = canPrepareLaunch && canLaunchThread;

  const projectThreads = useAtomValue(
    environmentId !== null && projectId !== null
      ? sakubanProjectThreadsAtom(scopeProjectRef(environmentId, projectId))
      : NO_PROJECT_THREADS_ATOM,
  );

  const controller = useSakubanWorkspace({ environmentId, projectId });
  const workspace = controller.workspace;
  const { launch, launching } = useSakubanLaunch({ environmentId, projectId });

  const workspaceMetaQuery = useEnvironmentQuery(
    environmentId !== null && projectId !== null
      ? sakubanEnvironment.workspaceQuery({ environmentId, input: { projectId } })
      : null,
  );
  const gitBranch = workspaceMetaQuery.data?.git?.branch ?? null;

  const activeView: SakubanPageView =
    search.view ?? (search.section || search.mode ? "board" : "overview");
  const boardMode: SakubanBoardMode = search.mode ?? "columns";

  const urlRef = search.section ?? null;

  const [localSelection, setLocalSelection] = useState<{
    readonly scopeKey: string;
    readonly urlRef: string | null;
    readonly ref: string;
  } | null>(null);
  const [selectedChapterState, setSelectedChapterState] = useState<{
    readonly scopeKey: string;
    readonly chapterKey: string;
  } | null>(null);
  const [editingState, setEditingState] = useState<{
    readonly scopeKey: string;
    readonly ref: string;
  } | null>(null);
  const [auxPanelState, setAuxPanelState] = useState<SakubanAuxPanelState | null>(null);
  const [checkpointDrafts, setCheckpointDrafts] = useState<Readonly<Record<string, string>>>({});
  const checkpointDraft = checkpointDrafts[scopeKey] ?? "";
  const setCheckpointDraft = (next: string) =>
    setCheckpointDrafts((prev) => ({ ...prev, [scopeKey]: next }));
  const isNarrowOverlay = useMediaQuery("max-lg");
  const viewModeKey = `${scopeKey}:${activeView}:${boardMode}`;
  const [prevViewModeKey, setPrevViewModeKey] = useState(viewModeKey);
  if (viewModeKey !== prevViewModeKey) {
    setPrevViewModeKey(viewModeKey);
    if (auxPanelState?.kind === "run" && (activeView !== "board" || boardMode !== "columns")) {
      setAuxPanelState(null);
    }
  }
  const [launchingTarget, setLaunchingTarget] = useState<{
    readonly scopeKey: string;
    readonly sectionRef: string;
    readonly sectionTitle: string;
  } | null>(null);
  const [scope, setScope] = useState<RunScope>("slice");
  const [revealKey, setRevealKey] = useState(0);
  const [treeSyncId, setTreeSyncId] = useState(0);
  const [compareThreadIds, setCompareThreadIds] = useState<ReadonlyArray<ThreadId> | null>(null);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<(() => void) | null>(null);
  const [isEditorDirty, setIsEditorDirty] = useState(false);
  const [lastWrittenUrl, setLastWrittenUrl] = useState<string | null>(null);
  const [specBrowserOpen, setSpecBrowserOpen] = useLocalStorage(
    "t3code:sakuban:spec-browser-open",
    true,
    Schema.Boolean,
  );
  const [mobileSpecBrowserOpen, setMobileSpecBrowserOpen] = useState(false);

  const showSpecBrowser = sidebar.isMobile ? mobileSpecBrowserOpen : specBrowserOpen;
  const toggleSpecBrowser = () => {
    if (sidebar.isMobile) {
      setMobileSpecBrowserOpen((prev) => !prev);
    } else {
      setSpecBrowserOpen((prev) => !prev);
    }
  };

  const selectedChapterKey =
    selectedChapterState?.scopeKey === scopeKey ? selectedChapterState.chapterKey : null;
  const editingRef = editingState?.scopeKey === scopeKey ? editingState.ref : null;
  const setEditingRef = (ref: string | null) =>
    setEditingState(ref === null ? null : { scopeKey, ref });
  const editorDirtyRef = useRef(false);
  const editSessionRef = useRef(0);
  const launchSessionRef = useRef(0);
  const editingBaseHashRef = useRef<string | null>(null);
  const discardDialogOpenRef = useRef(false);
  const isOnBoardRef = useRef(activeView === "board");

  const closeAuxPanel = () => {
    launchSessionRef.current += 1;
    setAuxPanelState(null);
  };

  const setRunOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    launchSessionRef.current += 1;
    setAuxPanelState((prev) => {
      const current = prev !== null && prev.scopeKey === scopeKey && prev.kind === "run";
      const shouldOpen = typeof next === "function" ? next(current) : next;
      return shouldOpen ? { kind: "run", scopeKey } : null;
    });
  };

  useBlocker({
    shouldBlockFn: async () => {
      if (editingRef === null || !editorDirtyRef.current) return false;
      const discard = await (requestConfirmDialog(
        gt`Discard unsaved edits? Your changes to this section will be lost.`,
        { variant: "destructive" },
      ) ?? Promise.resolve(false));
      if (discard) {
        editSessionRef.current += 1;
        editingBaseHashRef.current = null;
        editorDirtyRef.current = false;
        setIsEditorDirty(false);
        setEditingRef(null);
      }
      return !discard;
    },
    enableBeforeUnload: () => isEditorDirty && editingRef !== null,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks whether the board is active so in-flight async mutations never navigate after leaving
  useEffect(() => {
    isOnBoardRef.current = activeView === "board";
    return () => {
      isOnBoardRef.current = false;
    };
  }, [activeView]);

  const localRef =
    localSelection !== null &&
    localSelection.scopeKey === scopeKey &&
    (localSelection.urlRef === urlRef || urlRef === lastWrittenUrl)
      ? localSelection.ref
      : null;
  const rawSelectedRef = localRef ?? urlRef;
  const selectedSection =
    workspace && rawSelectedRef
      ? (resolveStoredRef(workspace, rawSelectedRef) ?? workspace.sections[0] ?? null)
      : (workspace?.sections[0] ?? null);
  const effectiveSelectedRef = selectedSection?.ref ?? null;
  const activeAuxPanel =
    auxPanelState !== null && auxPanelState.scopeKey === scopeKey ? auxPanelState : null;
  const runOpen =
    activeAuxPanel?.kind === "run" &&
    activeView === "board" &&
    boardMode === "columns" &&
    selectedSection !== null;
  const selectionSettled = localRef === null || localRef === urlRef;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- collapses the app sidebar while the full-bleed Sakuban Board is open and restores it after
  useEffect(() => {
    if (activeView !== "board") return;
    const wasOpen = sidebar.open && !sidebar.isMobile;
    if (wasOpen) sidebar.setOpen(false, { persist: false });
    return () => {
      if (wasOpen) sidebar.setOpen(true, { persist: false });
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- sync sidebar collapse on entering/leaving board view
  }, [activeView]);

  const overview =
    environmentId !== null && projectId !== null
      ? buildProjectOverviewModel({
          environmentId,
          projectId,
          threads: projectThreads,
          workspace,
        })
      : null;

  const specDiffThread =
    activeAuxPanel?.kind === "spec-diff"
      ? (projectThreads.find((t) => t.id === activeAuxPanel.threadId) ?? null)
      : null;

  const liveProjectThreads = projectThreads.filter((t) => t.archivedAt === null);

  const threadsBySection = indexThreadsBySection(liveProjectThreads, workspace);

  const updateSearch = (
    patch: Partial<{
      view: SakubanPageView | undefined;
      mode: SakubanBoardMode | undefined;
      env: string | undefined;
      project: string | undefined;
      section: string | undefined;
    }>,
    options?: { replace?: boolean },
  ) => {
    void navigate({
      from: "/projects/$projectKey",
      to: "/projects/$projectKey",
      params: { projectKey },
      search: (prev) => ({ ...prev, ...patch }),
      replace: options?.replace ?? false,
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces URL updates while arrowing across board cards so rapid navigation stays instant
  useEffect(() => {
    if (activeView !== "board" || localRef === null || localRef === urlRef) return;
    const timer = window.setTimeout(() => {
      if (!isOnBoardRef.current) return;
      setLastWrittenUrl(localRef);
      updateSearch({ section: localRef }, { replace: true });
    }, 250);
    return () => window.clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- only debounce when localRef diverges from urlRef on the board
  }, [activeView, localRef, urlRef]);

  const guardDirty = (action: () => void) => {
    if (editingRef === null || !editorDirtyRef.current) {
      action();
      return;
    }
    if (discardDialogOpenRef.current) return;
    discardDialogOpenRef.current = true;
    setPendingDiscardAction(() => () => {
      editSessionRef.current += 1;
      editingBaseHashRef.current = null;
      editorDirtyRef.current = false;
      setIsEditorDirty(false);
      setEditingRef(null);
      action();
    });
  };

  const handleEditorDirtyChange = (dirty: boolean) => {
    editorDirtyRef.current = dirty;
    setIsEditorDirty(dirty);
  };

  const handleStartEdit = useStableCallback((nextRef: string) => {
    if (!canWrite || editingRef === nextRef) return;
    guardDirty(() => {
      editSessionRef.current += 1;
      const section = workspace ? getSection(workspace, nextRef) : null;
      const chapter =
        section && workspace ? workspace.chapters.find((c) => c.key === section.chapterKey) : null;
      editingBaseHashRef.current = chapter?.hash ?? null;
      editorDirtyRef.current = false;
      setIsEditorDirty(false);
      closeAuxPanel();
      setSelectedChapterState(null);
      setLocalSelection({ scopeKey, urlRef, ref: nextRef });
      setEditingRef(nextRef);
    });
  });

  const handleCancelEdit = () => {
    editSessionRef.current += 1;
    editingBaseHashRef.current = null;
    editorDirtyRef.current = false;
    setIsEditorDirty(false);
    setEditingRef(null);
  };

  const handleSaveSection = async (ref: string, title: string, body: string) => {
    const session = editSessionRef.current;
    const savedRef = await controller.saveSection(ref, title, body, editingBaseHashRef.current);
    if (savedRef && editSessionRef.current === session && isOnBoardRef.current) {
      editingBaseHashRef.current = null;
      editorDirtyRef.current = false;
      setIsEditorDirty(false);
      setEditingRef(null);
      if (savedRef !== ref) {
        handleSelectSection(savedRef);
      }
    }
  };

  const handleSwitchView = (nextView: SakubanPageView) => {
    guardDirty(() => {
      closeAuxPanel();
      if (nextView === "overview") {
        updateSearch({ view: "overview", mode: undefined });
      } else {
        updateSearch({ view: "board" });
      }
    });
  };

  const handleSwitchBoardMode = (nextMode: SakubanBoardMode) => {
    guardDirty(() => {
      closeAuxPanel();
      updateSearch({ view: "board", mode: nextMode }, { replace: true });
    });
  };

  const applySelectSection = (ref: string) => {
    launchSessionRef.current += 1;
    setSelectedChapterState(null);
    setLocalSelection({ scopeKey, urlRef, ref });
  };

  const handleSelectSection = useStableCallback((ref: string) => {
    if (editingRef !== null && editingRef !== ref) {
      if (editorDirtyRef.current) {
        guardDirty(() => {
          applySelectSection(ref);
        });
        return;
      }
      editSessionRef.current += 1;
      editingBaseHashRef.current = null;
      setEditingRef(null);
    }
    applySelectSection(ref);
  });

  const handleSearchSelectSection = (ref: string) => {
    const selectAndReveal = () => {
      applySelectSection(ref);
      setRevealKey((prev) => prev + 1);
    };
    if (editingRef !== null && editingRef !== ref) {
      if (editorDirtyRef.current) {
        guardDirty(selectAndReveal);
        return;
      }
      editSessionRef.current += 1;
      editingBaseHashRef.current = null;
      setEditingRef(null);
    }
    selectAndReveal();
  };

  const handleSelectChapter = (chapterKey: string) => {
    const selectChapter = () => {
      closeAuxPanel();
      setSelectedChapterState({ scopeKey, chapterKey });
      setRevealKey((prev) => prev + 1);
    };
    if (editingRef !== null) {
      if (editorDirtyRef.current) {
        guardDirty(selectChapter);
        return;
      }
      editSessionRef.current += 1;
      editingBaseHashRef.current = null;
      setEditingRef(null);
    }
    selectChapter();
  };

  const handleOpenSpecChanges = (threadId: ThreadId) => {
    launchSessionRef.current += 1;
    setAuxPanelState({ kind: "spec-diff", scopeKey, threadId });
  };

  const handleOpenProposals = (threadId: ThreadId) => {
    launchSessionRef.current += 1;
    setAuxPanelState({ kind: "proposals", scopeKey, threadId });
  };

  const handleOpenHistory = () => {
    launchSessionRef.current += 1;
    setAuxPanelState({ kind: "history", scopeKey });
  };

  const handleRerunFromSpecDiff = (sectionRef: string, runScope: RunScope) => {
    const resolved = workspace ? resolveStoredRef(workspace, sectionRef) : null;
    if (!resolved) return;
    guardDirty(() => {
      setCompareThreadIds(null);
      setScope(runScope);
      updateSearch({ view: "board", mode: "columns", section: resolved.ref });
      applySelectSection(resolved.ref);
      setRunOpen(true);
    });
  };

  const handleOpenBoard = (sectionRef?: string) => {
    closeAuxPanel();
    setCompareThreadIds(null);
    updateSearch({
      view: "board",
      mode: "columns",
      ...(sectionRef ? { section: sectionRef } : {}),
    });
  };

  const handleOpenCompare = (sectionRef: string, threadIds?: ReadonlyArray<ThreadId>) => {
    guardDirty(() => {
      closeAuxPanel();
      setCompareThreadIds(threadIds && threadIds.length >= 2 ? threadIds : null);
      updateSearch({
        view: "board",
        mode: "compare",
        section: sectionRef,
      });
    });
  };

  const handleOpenThread = (threadId: ThreadId) => {
    if (!environmentId) return;
    guardDirty(() => {
      closeAuxPanel();
      if (!sidebar.isMobile) sidebar.setOpen(true, { persist: false });
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId },
      });
    });
  };

  const handleSelectCheckout = (nextEnv: EnvironmentId, nextProject: ProjectId) => {
    guardDirty(() => {
      closeAuxPanel();
      updateSearch({ env: nextEnv, project: nextProject });
    });
  };

  const handleCreateNewThread = () => {
    if (!environmentId || !projectId) return;
    guardDirty(() => {
      closeAuxPanel();
      if (!sidebar.isMobile) sidebar.setOpen(true, { persist: false });
      void handleNewThread(scopeProjectRef(environmentId, projectId));
    });
  };

  const handleStartLaunch = async (input: {
    readonly sectionRef: string;
    readonly sectionTitle: string;
    readonly scope: RunScope;
    readonly models: ReadonlyArray<ModelSelection>;
    readonly expectedRevision?: string | undefined;
  }) => {
    const token = launchSessionRef.current;
    setLaunchingTarget({
      scopeKey,
      sectionRef: input.sectionRef,
      sectionTitle: input.sectionTitle,
    });
    const result = await launch({
      sectionRef: input.sectionRef,
      scope: input.scope,
      models: input.models,
      expectedRevision: input.expectedRevision,
      onRevisionMismatch: controller.refresh,
    });
    setLaunchingTarget(null);
    if (result.createdThreadIds.length > 0 && launchSessionRef.current === token) {
      setRunOpen(false);
    }
  };

  const handleOpenComposerFromLaunch = (compiledText: string) => {
    if (!environmentId || !projectId) return;
    guardDirty(() => {
      closeAuxPanel();
      if (!sidebar.isMobile) sidebar.setOpen(true, { persist: false });
      void handleNewThread(scopeProjectRef(environmentId, projectId), {
        prompt: compiledText,
        envMode: controller.hasGit ? "worktree" : "local",
        environmentSelection: "manual",
      });
    });
  };

  const handleOpenSettings = () => {
    guardDirty(() => {
      closeAuxPanel();
      void navigate({
        to: "/settings/projects",
        search: { project: projectKey },
      });
    });
  };

  const renderCardMeta = (section: Section, isSelected: boolean) =>
    environmentId && workspace ? (
      <SakubanSectionMeta
        environmentId={environmentId}
        section={section}
        threads={threadsBySection.get(section.ref)}
        isSelected={isSelected}
        hasSubsections={getChildren(workspace, section).length > 0}
        onStartEdit={handleStartEdit}
        onSetStatus={(ref, status) => {
          void controller.setStatus(ref, status);
        }}
        onDelete={(ref) => {
          void controller.deleteSectionByRef(ref).then((result) => {
            if (result.deleted && result.nextRef && isOnBoardRef.current) {
              handleSelectSection(result.nextRef);
            }
          });
        }}
      />
    ) : null;

  const isMac = isMacPlatform(typeof navigator === "undefined" ? "" : navigator.platform);

  const selectedThreads = selectedSection
    ? (threadsBySection.get(selectedSection.ref)?.all ?? [])
    : [];
  const selectedActiveThreads = selectedSection
    ? (threadsBySection.get(selectedSection.ref)?.active ?? [])
    : [];
  const compareThreads =
    compareThreadIds !== null
      ? selectedThreads.filter((t) => compareThreadIds.includes(t.id))
      : selectedThreads;
  const effectiveCompareThreads = compareThreads.length >= 2 ? compareThreads : selectedThreads;
  const specRevisionKey = controller.files.map((f) => `${f.path}:${f.hash}`).join("|");

  let auxPanelContent = null;
  let auxPanelAriaLabel = "";
  if (activeAuxPanel !== null) {
    if (
      activeAuxPanel.kind === "run" &&
      runOpen &&
      selectedSection &&
      environmentId &&
      activeProject &&
      workspace
    ) {
      auxPanelAriaLabel = gt`Run section`;
      auxPanelContent = (
        <SakubanLaunchPopover
          environmentId={environmentId}
          project={activeProject}
          workspace={workspace}
          specDir={controller.specDir}
          saving={controller.saving}
          launching={launching}
          launchingSectionTitle={
            launchingTarget?.scopeKey === scopeKey ? launchingTarget.sectionTitle : null
          }
          section={selectedSection}
          scope={scope}
          onScopeChange={setScope}
          onStart={(input) => void handleStartLaunch(input)}
          onOpenComposer={handleOpenComposerFromLaunch}
          onClose={closeAuxPanel}
        />
      );
    } else if (
      activeAuxPanel.kind === "spec-diff" &&
      specDiffThread !== null &&
      environmentId &&
      projectId
    ) {
      auxPanelAriaLabel = gt`Spec changes`;
      auxPanelContent = (
        <SakubanSpecChangePanel
          environmentId={environmentId}
          projectId={projectId}
          thread={specDiffThread}
          specRevisionKey={specRevisionKey}
          canLaunch={canLaunch}
          onOpenThread={handleOpenThread}
          onSelectSection={(ref) => handleOpenBoard(ref)}
          onRerunSection={handleRerunFromSpecDiff}
          onClose={closeAuxPanel}
        />
      );
    } else if (activeAuxPanel.kind === "proposals" && environmentId && projectId) {
      auxPanelAriaLabel = gt`Spec proposals`;
      auxPanelContent = (
        <SakubanProposalsPanel
          environmentId={environmentId}
          section={selectedSection}
          threads={selectedActiveThreads}
          selectedThreadId={activeAuxPanel.threadId}
          onSelectThread={handleOpenProposals}
          currentFiles={controller.files}
          onApplied={controller.refresh}
          onClose={closeAuxPanel}
        />
      );
    } else if (activeAuxPanel.kind === "history" && environmentId && projectId) {
      auxPanelAriaLabel = gt`Spec history`;
      auxPanelContent = (
        <SakubanHistoryPanel
          environmentId={environmentId}
          projectId={projectId}
          section={selectedSection}
          gitBranch={gitBranch}
          dirtySpecFiles={controller.dirtySpecFiles}
          draftMessage={checkpointDraft}
          onDraftMessageChange={setCheckpointDraft}
          onCheckpoint={controller.checkpoint}
          onClose={closeAuxPanel}
        />
      );
    }
  }

  const hasAuxPanel = auxPanelContent !== null;
  const auxPanelKey =
    activeAuxPanel === null
      ? ""
      : activeAuxPanel.kind === "spec-diff" || activeAuxPanel.kind === "proposals"
        ? `${activeAuxPanel.kind}:${activeAuxPanel.threadId ?? ""}`
        : activeAuxPanel.kind;
  const mainContentInert = hasAuxPanel && isNarrowOverlay;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds board-level R (Run), Escape, and Cmd+Z / Cmd+Shift+Z keyboard shortcuts
  useEffect(() => {
    const onBoard = activeView === "board" && boardMode !== "compare";
    if (!onBoard && !hasAuxPanel) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (hasAuxPanel) {
          if (isModelPickerOpen(document) || hasVisibleBlockingOverlay(document)) return;
          event.preventDefault();
          closeAuxPanel();
          return;
        }
        if (onBoard && editingRef !== null) {
          event.preventDefault();
          guardDirty(handleCancelEdit);
        }
        return;
      }

      if (!onBoard) return;

      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "z") {
        if (
          !canWrite ||
          isEditableTarget(event.target) ||
          (event.target instanceof Element &&
            event.target.closest('[data-sakuban="aux-panel"]') !== null)
        ) {
          return;
        }
        event.preventDefault();
        if (event.shiftKey) {
          if (controller.canRedo && !controller.saving) {
            void controller.redo().then((ref) => {
              if (ref && isOnBoardRef.current) handleSelectSection(ref);
            });
          }
        } else if (controller.canUndo && !controller.saving) {
          void controller.undo().then((ref) => {
            if (ref && isOnBoardRef.current) handleSelectSection(ref);
          });
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (editingRef !== null || !canLaunch || isEditableTarget(event.target)) return;
      if (event.key.toLowerCase() === "r" && effectiveSelectedRef && boardMode === "columns") {
        if (
          !runOpen &&
          event.target instanceof Element &&
          event.target.closest('[data-sakuban="aux-panel"]') !== null
        ) {
          return;
        }
        event.preventDefault();
        setRunOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    activeView,
    boardMode,
    canLaunch,
    canWrite,
    closeAuxPanel,
    controller,
    editingRef,
    effectiveSelectedRef,
    guardDirty,
    handleCancelEdit,
    handleSelectSection,
    hasAuxPanel,
    runOpen,
    setRunOpen,
  ]);

  return (
    <SidebarInset className="flex h-full min-h-0 flex-col">
      <WorkspacePageHeader
        electron={isElectron}
        className="justify-between border-b border-border/60"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {activeProject ? (
            <ProjectFavicon project={activeProject} className="size-4 shrink-0" />
          ) : null}
          <h1 className="truncate text-sm font-semibold text-foreground">{resolved.displayName}</h1>
          <SakubanCheckoutPicker
            candidates={resolved.candidates}
            activeEnvironmentId={environmentId}
            activeProjectId={projectId}
            onSelectCheckout={handleSelectCheckout}
          />
          <div
            role="tablist"
            aria-label={gt`Project view`}
            className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 p-0.5 text-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeView === "overview"}
              onClick={() => handleSwitchView("overview")}
              className={`rounded px-2.5 py-0.5 font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                activeView === "overview"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <T>Overview</T>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === "board"}
              onClick={() => handleSwitchView("board")}
              className={`rounded px-2.5 py-0.5 font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                activeView === "board"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <T>Board</T>
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={!activeProject}
            onClick={handleCreateNewThread}
          >
            <PlusIcon />
            <T>Thread</T>
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Project settings`}
            onClick={handleOpenSettings}
          >
            <SettingsIcon />
          </Button>
        </div>
      </WorkspacePageHeader>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @container"
          inert={mainContentInert}
        >
          {!activeProject ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
              <T>Project not found.</T>
            </div>
          ) : activeView === "overview" ? (
            overview ? (
              <div className="min-h-0 flex-1 overflow-y-auto">
                <GeminiOverviewHub
                  projectTitle={resolved.displayName}
                  gitBranch={gitBranch}
                  dirtySpecCount={controller.dirtySpecFiles.length}
                  overview={overview}
                  workspace={workspace}
                  threadsBySection={threadsBySection}
                  specPending={controller.isPending}
                  specError={controller.error}
                  canWrite={canWrite}
                  onRefreshSpec={controller.refresh}
                  onOpenBoard={handleOpenBoard}
                  onOpenThread={handleOpenThread}
                  onOpenCompare={handleOpenCompare}
                  onOpenSpecChanges={handleOpenSpecChanges}
                />
              </div>
            ) : null
          ) : controller.isPending && !workspace ? (
            <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
              <T>Loading project spec…</T>
            </div>
          ) : controller.error && !workspace ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
              <p className="max-w-md text-sm text-destructive">{controller.error}</p>
              <Button variant="outline" size="sm" onClick={controller.refresh}>
                <T>Retry</T>
              </Button>
            </div>
          ) : !workspace || workspace.chapters.length === 0 ? (
            <SakubanEmptySpecCard
              specDir={controller.specDir}
              saving={controller.saving}
              canWrite={canWrite}
              onCreateFirstChapter={async (title, body) => {
                if (!canWrite) return;
                const ref = await controller.createFirstChapter(title, body);
                if (ref && isOnBoardRef.current) handleSelectSection(ref);
              }}
            />
          ) : (
            <>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border/60 bg-background/80 px-4 py-1.5 @3xl:grid @3xl:grid-cols-[1fr_auto_1fr]">
                <div className="flex items-center gap-2">
                  {boardMode === "compare" ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => handleSwitchBoardMode("columns")}
                    >
                      <ArrowLeftIcon />
                      <T>Back to board</T>
                    </Button>
                  ) : (
                    <>
                      <SharedTooltipTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant={showSpecBrowser ? "secondary" : "ghost"}
                            aria-pressed={showSpecBrowser}
                            aria-label={showSpecBrowser ? gt`Hide spec files` : gt`Show spec files`}
                            onClick={toggleSpecBrowser}
                          />
                        }
                        label={showSpecBrowser ? gt`Hide spec files` : gt`Show spec files`}
                      >
                        <FolderTreeIcon />
                      </SharedTooltipTrigger>
                      <div className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 p-0.5 text-xs">
                        <button
                          type="button"
                          onClick={() => handleSwitchBoardMode("columns")}
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                            boardMode === "columns"
                              ? "bg-background text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <Columns3Icon className="size-3.5" />
                          <T>Columns</T>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSwitchBoardMode("document")}
                          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                            boardMode === "document"
                              ? "bg-background text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <FileTextIcon className="size-3.5" />
                          <T>Document</T>
                        </button>
                      </div>
                    </>
                  )}
                </div>

                <div className="flex min-w-0 items-center justify-center gap-1.5">
                  {boardMode !== "compare" ? (
                    <>
                      <SakubanSearchInput
                        workspace={workspace}
                        selectedRef={effectiveSelectedRef}
                        onSelectSection={handleSearchSelectSection}
                        onCloseFocus={() => setRevealKey((prev) => prev + 1)}
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={isMac ? gt`Undo (⌘Z)` : gt`Undo (Ctrl+Z)`}
                        disabled={!canWrite || !controller.canUndo || controller.saving}
                        onClick={() => {
                          void controller.undo().then((ref) => {
                            if (ref && isOnBoardRef.current) handleSelectSection(ref);
                          });
                        }}
                      >
                        <Undo2Icon />
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={isMac ? gt`Redo (⌘⇧Z)` : gt`Redo (Ctrl+Shift+Z)`}
                        disabled={!canWrite || !controller.canRedo || controller.saving}
                        onClick={() => {
                          void controller.redo().then((ref) => {
                            if (ref && isOnBoardRef.current) handleSelectSection(ref);
                          });
                        }}
                      >
                        <Redo2Icon />
                      </Button>
                    </>
                  ) : null}
                </div>

                <div className="flex items-center justify-end">
                  {gitBranch || controller.dirtySpecFiles.length > 0 ? (
                    <button
                      type="button"
                      onClick={handleOpenHistory}
                      className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @3xl:flex-nowrap @3xl:whitespace-nowrap"
                    >
                      {gitBranch ? (
                        <span
                          dir="ltr"
                          className="inline-flex items-center gap-1 font-mono break-all @3xl:break-normal @3xl:whitespace-nowrap"
                        >
                          <GitBranchIcon className="size-3 shrink-0" />
                          {gitBranch}
                        </span>
                      ) : null}
                      {controller.dirtySpecFiles.length > 0 ? (
                        <Badge size="sm" variant="warning">
                          +<Var>{controller.dirtySpecFiles.length}</Var>
                        </Badge>
                      ) : null}
                    </button>
                  ) : null}
                </div>
              </div>

              {boardMode === "compare" && selectedSection && environmentId && projectId ? (
                <div className="min-h-0 flex-1 overflow-hidden">
                  <SakubanCompareView
                    environmentId={environmentId}
                    projectId={projectId}
                    workspace={workspace}
                    files={controller.files}
                    section={selectedSection}
                    threads={effectiveCompareThreads}
                    onOpenThread={handleOpenThread}
                    onSelectSection={handleSelectSection}
                    onProposalApplied={controller.refresh}
                    onOpenSpecChanges={handleOpenSpecChanges}
                  />
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 overflow-hidden">
                  {showSpecBrowser && environmentId !== null ? (
                    <SakubanSpecBrowser
                      environmentId={environmentId}
                      workspaceRoot={activeProject.workspaceRoot}
                      specDir={controller.specDir ?? "spec"}
                      workspace={workspace}
                      selectedRef={effectiveSelectedRef}
                      selectedChapterKey={selectedChapterKey}
                      showRunCounts={boardMode === "columns"}
                      syncRevealId={treeSyncId}
                      threadsBySection={threadsBySection}
                      specMutationId={controller.files.map((f) => `${f.path}:${f.hash}`).join("|")}
                      onSelectSection={handleSearchSelectSection}
                      onSelectChapter={handleSelectChapter}
                      onRefresh={() => guardDirty(controller.refresh)}
                    />
                  ) : null}
                  <div className="relative min-w-0 flex-1 overflow-hidden">
                    {boardMode === "document" ? (
                      <SakubanDocumentView
                        workspace={workspace}
                        selectedRef={effectiveSelectedRef}
                        selectedChapterKey={selectedChapterKey}
                        editingRef={editingRef}
                        editorKeyPrefix={scopeKey}
                        saving={controller.saving}
                        canWrite={canWrite}
                        revealKey={String(revealKey)}
                        onSelectSection={handleSelectSection}
                        onStartEdit={handleStartEdit}
                        onCancelEdit={handleCancelEdit}
                        onSaveSection={handleSaveSection}
                        onEditorDirtyChange={handleEditorDirtyChange}
                      />
                    ) : (
                      <SakubanColumnsCanvas
                        workspace={workspace}
                        selectedRef={effectiveSelectedRef}
                        editingRef={editingRef}
                        scope={scope}
                        contextHighlight={runOpen}
                        saving={controller.saving}
                        canWrite={canWrite}
                        editorKeyPrefix={scopeKey}
                        onEditorDirtyChange={handleEditorDirtyChange}
                        revealKey={String(revealKey)}
                        showTrail={true}
                        onSelectSection={handleSelectSection}
                        onStartEdit={handleStartEdit}
                        onCancelEdit={handleCancelEdit}
                        onSaveSection={handleSaveSection}
                        onAddSibling={(ref, position) => {
                          guardDirty(() => {
                            void controller.addSiblingSection(ref, position).then((created) => {
                              if (created && isOnBoardRef.current) {
                                handleSelectSection(created);
                                handleStartEdit(created);
                              }
                            });
                          });
                        }}
                        onAddChild={(ref) => {
                          guardDirty(() => {
                            void controller.addChildSection(ref).then((created) => {
                              if (created && isOnBoardRef.current) {
                                handleSelectSection(created);
                                handleStartEdit(created);
                              }
                            });
                          });
                        }}
                        onAddFirstSection={(chapterKey) => {
                          guardDirty(() => {
                            void controller.addFirstSection(chapterKey).then((created) => {
                              if (created && isOnBoardRef.current) {
                                handleSelectSection(created);
                                handleStartEdit(created);
                              }
                            });
                          });
                        }}
                        onMoveSibling={(ref, dir) => {
                          if (editingRef !== null && editorDirtyRef.current) {
                            guardDirty(() => {
                              void controller.moveSectionSibling(ref, dir);
                            });
                            return Promise.resolve(null);
                          }
                          return controller.moveSectionSibling(ref, dir);
                        }}
                        onRelocateCard={(fromRef, targetRef, placement) => {
                          guardDirty(() => {
                            void controller
                              .relocateCard(fromRef, targetRef, placement)
                              .then((moved) => {
                                if (moved && isOnBoardRef.current) handleSelectSection(moved);
                              });
                          });
                        }}
                        renderCardMeta={renderCardMeta}
                        renderCardFooter={(section) =>
                          environmentId && projectId ? (
                            <SakubanCardFooter
                              environmentId={environmentId}
                              projectId={projectId}
                              loadDetails={selectionSettled}
                              section={section}
                              threads={threadsBySection.get(section.ref)}
                              workspace={workspace}
                              files={controller.files}
                              runOpen={runOpen}
                              onEdit={() => handleStartEdit(section.ref)}
                              onRun={() => setRunOpen((prev) => !prev)}
                              onCompare={() => handleOpenCompare(section.ref)}
                              onOpenThread={handleOpenThread}
                              onOpenProposals={handleOpenProposals}
                              onOpenSpecChanges={handleOpenSpecChanges}
                            />
                          ) : null
                        }
                      />
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        {auxPanelContent !== null ? (
          <SakubanAuxPanel
            ariaLabel={auxPanelAriaLabel}
            panelKey={auxPanelKey}
            onClose={closeAuxPanel}
          >
            {auxPanelContent}
          </SakubanAuxPanel>
        ) : null}
      </div>

      <AlertDialog
        open={pendingDiscardAction !== null}
        onOpenChange={(open) => {
          if (!open) {
            discardDialogOpenRef.current = false;
            setPendingDiscardAction(null);
            setTreeSyncId((n) => n + 1);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Discard unsaved edits?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>Your changes to this section haven&apos;t been saved yet.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                const action = pendingDiscardAction;
                discardDialogOpenRef.current = false;
                setPendingDiscardAction(null);
                action?.();
              }}
            >
              <T>Discard</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SidebarInset>
  );
}
