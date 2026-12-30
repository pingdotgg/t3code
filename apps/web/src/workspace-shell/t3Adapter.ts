/* oxlint-disable react/preserve-manual-memoization, react/set-state-in-effect, t3code/no-manual-memo, t3code/no-unreasoned-state-sync, t3code/no-untranslated-copy -- fork-only workspace-shell stays isolated from upstream i18n and UI rules */
/**
 * Single boundary adapter between the Orca-style `workspace-shell` and upstream T3 Code.
 *
 * Keeping all upstream store/hook imports in this file ensures that when a new T3 Code
 * release changes internal selectors, types, or routing helpers, you only fix this file.
 */
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { parseDiffFromFile } from "@pierre/diffs";
import type { FileDiffMetadata } from "@pierre/diffs/types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { deriveLatestContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { hasUnseenRunFailure, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  repositoryFilePath,
  turnChanges,
  turnDiffSections,
  turnHasChanges,
} from "@t3tools/client-runtime/state/thread-repositories";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  GitRefName,
  NonBlankString,
  ThreadId,
  trimAsciiWhitespace,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { buildRemoteOpenUrl } from "@t3tools/contracts/editor";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { GitStackedAction, VcsRef } from "@t3tools/contracts/git";
import type { IssueListEntry } from "@t3tools/contracts/issue";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ProjectScript, ProjectScriptIcon } from "@t3tools/contracts/project";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import type {
  ReviewDiffChangeType,
  ReviewDiffFileStat,
  ReviewDiffPreviewSource,
  ReviewDiffPreviewSourceKind,
} from "@t3tools/contracts/review";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";

import { openCommandPalette } from "../commandPaletteBus";
import { BranchPicker, BranchPickerRefItem } from "../components/BranchPicker";
import {
  deriveLocalBranchNameFromRemoteRef,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
} from "../components/BranchToolbar.logic";
import ChatView from "../components/ChatView";
import { BackgroundThreadContext, HiddenThreadContext } from "../components/chat/backgroundThread";
import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { ThreadDetailsMachineLoad } from "../components/chat/ThreadDetailsMachineLoad";
import { ThreadSubagentsPanel } from "../components/chat/ThreadSubagentsPanel";
import { ThreadDetailsContext, ThreadDetailsUsage } from "../components/chat/ThreadDetailsUsage";
import { useProjectScriptEditing } from "../components/chat/useProjectScriptEditing";
import { DevicePanel } from "../components/device/DevicePanel";
import DiffPanel from "../components/DiffPanel";
import { StyledDiffCodeView } from "../components/diffs/StyledDiffCodeView";
import FileBrowserPanel from "../components/files/FileBrowserPanel";
import FilePreviewPanel from "../components/files/FilePreviewPanel";
import { PreviewPanel } from "../components/preview/PreviewPanel";
import { closePreviewSession } from "../components/preview/closePreviewSession";
import { openPreviewSession } from "../components/preview/openPreviewSession";
import { PullRequestDetailPanel } from "../components/pullRequest/PullRequestDetailPanel";
import { ThreadPullRequestsPanel } from "../components/pullRequest/ThreadPullRequestsPanel";
import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  editorRequestForScript,
  ProjectScriptEditorDialog,
  ScriptIcon,
  type NewProjectScriptInput,
  type ProjectScriptActionResult,
  type ProjectScriptEditorRequest,
  type ProjectScriptSubmit,
} from "../components/projectScriptEditor";
import { isAppModalPage, isSidebarUtilityPage } from "../components/sidebar/mainAppLocation";
import { SidebarChromeFooter } from "../components/sidebar/SidebarChrome";
import { TerminalViewport } from "../components/ThreadTerminalDrawer";
import {
  isLegacyPlainWriteAbort,
  terminalInputWriter,
} from "../components/terminal/terminalInputWriter";
import { Button } from "../components/ui/button";
import { ComboboxItem, ComboboxTrigger } from "../components/ui/combobox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../components/ui/menu";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { useOpenInPreferredEditor, usePreferredEditor } from "../editorPreferences";
import { openRemoteEditorUrl, useRemoteCapableEditors, useRemoteOpenState } from "../remoteOpen";
import { isElectron } from "../env";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { useRenderedAppearance } from "../hooks/useTheme";
import { getDiffLineStat, getRenderablePatch, useDiffThemeName } from "../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";
import { readT3ProjectFile } from "../lib/t3ProjectFileDefaults";
import { newDraftId, newThreadId } from "../lib/utils";
import { previewStateAtom, useThreadPreviewState } from "../previewStateStore";
import {
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
  type RightPanelKind,
  type RightPanelSurface,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readProjects,
  readThreadShell,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShell,
  useThreadProjection,
  useThreadVisibleTurnItems,
  useVisibleThreadShells,
} from "../state/entities";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { environmentHostPressureAtom } from "../state/presentation";
import { useIssueList } from "../state/issues";
import { useCheckpointDiff, useDebouncedValue, usePaginatedBranches } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import { useWorkspaceMutationId } from "../hooks/useWorkspaceRevision";
import { previewEnvironment } from "../state/preview";
import { reviewEnvironment } from "../state/review";
import { useEnvironmentsWithScope } from "../state/session";
import {
  EMPTY_SERVER_PROVIDERS,
  environmentServerConfigsAtom,
  primaryServerKeybindingsAtom,
  serverEnvironment,
} from "../state/server";
import { terminalEnvironment } from "../state/terminal";
import { threadEnvironment } from "../state/threads";
import {
  chatGitStatusAtom,
  NO_CHAT_GIT_STATUS_ATOM,
  vcsActionManager,
  vcsEnvironment,
} from "../state/vcs";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";
import type { TurnDiffFileChange, TurnDiffSummary } from "../types";
import {
  buildWorktreeRegistryKey,
  useWorkspaceRegistryStore,
  type PersistedWorkspaceIssueLink,
} from "./workspaceRegistryStore";
import {
  resolveSubWorkspaceThreadKeys,
  useWorkspaceActiveAgentStore,
} from "./workspaceActiveAgent";
import { buildWorkspaceLayoutKey } from "./workspaceDockTransfer";
import {
  useWorkspaceTabsStore,
  type WorkspaceTabKind,
  type WorkspaceTabPlacement,
  type WorkspaceTabSpec,
} from "./workspaceTabsStore";

export {
  BackgroundThreadContext,
  BranchPicker as T3BranchPicker,
  BranchPickerRefItem as T3BranchPickerRefItem,
  Button as T3Button,
  ChatView as T3ChatView,
  ComboboxItem as T3ComboboxItem,
  ComboboxTrigger as T3ComboboxTrigger,
  DEFAULT_TERMINAL_ID,
  Dialog as T3Dialog,
  DialogDescription as T3DialogDescription,
  DialogFooter as T3DialogFooter,
  DialogHeader as T3DialogHeader,
  DialogPanel as T3DialogPanel,
  DialogPopup as T3DialogPopup,
  DialogTitle as T3DialogTitle,
  DiffPanel as T3DiffPanel,
  DevicePanel as T3DevicePanel,
  EMPTY_PROJECT_SCRIPT_INPUT,
  FileBrowserPanel as T3FileBrowserPanel,
  FilePreviewPanel as T3FilePreviewPanel,
  HiddenThreadContext,
  Menu as T3Menu,
  MenuItem as T3MenuItem,
  MenuPopup as T3MenuPopup,
  MenuSeparator as T3MenuSeparator,
  MenuShortcut as T3MenuShortcut,
  MenuTrigger as T3MenuTrigger,
  PreviewPanel as T3PreviewPanel,
  ProjectScriptEditorDialog as T3ProjectScriptEditorDialog,
  PullRequestDetailPanel as T3PullRequestDetailPanel,
  ScriptIcon as T3ScriptIcon,
  StyledDiffCodeView as T3StyledDiffCodeView,
  TerminalViewport as T3TerminalViewport,
  ThreadDetailsContext as T3ContextWindow,
  ThreadDetailsMachineLoad as T3MachineLoad,
  ThreadDetailsUsage as T3UsageLimits,
  ThreadPullRequestsPanel as T3ThreadPullRequestsPanel,
  ThreadSubagentsPanel as T3ThreadSubagentsPanel,
  SidebarChromeFooter as ClassicSidebarFooter,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  deriveLocalBranchNameFromRemoteRef,
  editorRequestForScript,
  getDiffLineStat,
  getRenderablePatch,
  isElectron,
  parseDiffFromFile,
  PREFERRED_HIGHLIGHTER,
  readThreadShell,
  repositoryFilePath,
  sanitizeNewRefName,
  scopedThreadKey,
  scopeThreadRef,
  selectActiveRightPanelSurface,
  shouldIncludeBranchPickerItem,
  ThreadId,
  trimAsciiWhitespace,
  turnChanges,
  turnDiffSections,
  turnHasChanges,
  useCheckpointDiff,
  useDiffThemeName,
  usePaginatedBranches,
  useQuietThreadShell,
  useRenderedAppearance,
  useRightPanelStore,
  useShownThreadRouteTarget,
  useThreadPreviewState,
};

export type {
  DraftId,
  EnvironmentId,
  FileDiffMetadata,
  GitStackedAction,
  IssueListEntry,
  NewProjectScriptInput,
  PersistedWorkspaceIssueLink,
  ProjectId,
  ProjectScript,
  ProjectScriptActionResult,
  ProjectScriptEditorRequest,
  ProjectScriptIcon,
  ProjectScriptSubmit,
  ResolvedKeybindingsConfig,
  ReviewDiffFileStat,
  ReviewDiffPreviewSource,
  RightPanelSurface,
  RunId,
  ScopedProjectRef,
  ScopedThreadRef,
  T3ProjectFileScript,
  TurnDiffFileChange,
  TurnDiffSummary,
  VcsRef,
};

export function selectTurnInDiffPanel(
  threadRef: ScopedThreadRef,
  runId: RunId,
  filePath?: string,
): void {
  useDiffPanelStore.getState().selectTurn(threadRef, runId, filePath);
}

export function selectWorkingTreeInDiffPanel(threadRef: ScopedThreadRef): void {
  useDiffPanelStore.getState().selectGitScope(threadRef, "unstaged");
}

export async function openWorkspacePreviewTab(threadRef: ScopedThreadRef): Promise<string | null> {
  const result = await openPreviewSession({
    openPreview: (args) =>
      runAtomCommand(appAtomRegistry, previewEnvironment.open, args, {
        reportFailure: false,
      }),
    threadRef,
  });
  return result._tag === "Success" ? result.value.tabId : null;
}

export async function closeWorkspacePreviewTab(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tabId: string;
}): Promise<void> {
  const threadRef = scopeThreadRef(input.environmentId, input.threadId);
  const state = appAtomRegistry.get(previewStateAtom(scopedThreadKey(threadRef)));
  const snapshot = state.sessions[input.tabId] ?? null;
  await closePreviewSession({
    closePreview: (args) =>
      runAtomCommand(appAtomRegistry, previewEnvironment.close, args, {
        reportFailure: false,
      }),
    snapshot,
    tabId: input.tabId,
    threadRef,
  });
}

export interface RunningSubprocessTerminal {
  readonly environmentId: EnvironmentId;
  readonly threadKey: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
}

const runningSubprocessTerminalsFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const metadata = get(terminalEnvironment.metadata({ environmentId, input: null }));
    if (metadata._tag !== "Success") return "[]";
    const active: Array<RunningSubprocessTerminal> = [];
    for (const summary of metadata.value) {
      if (summary.status === "running" && summary.hasRunningSubprocess) {
        active.push({
          environmentId,
          threadKey: scopedThreadKey(
            scopeThreadRef(environmentId, ThreadId.make(summary.threadId)),
          ),
          terminalId: summary.terminalId,
          cwd: summary.cwd,
          worktreePath: summary.worktreePath,
        });
      }
    }
    return JSON.stringify(active);
  }).pipe(Atom.withLabel(`workspace-running-terminals:${environmentId}`)),
);

const runningSubprocessTerminalsListAtom = environmentAtomList(
  "workspace-running-terminals",
  runningSubprocessTerminalsFamily,
);

const EMPTY_RUNNING_SUBPROCESS_TERMINALS: ReadonlyArray<RunningSubprocessTerminal> = [];

export function useRunningSubprocessTerminals(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<RunningSubprocessTerminal> {
  const readable = useEnvironmentsWithScope(
    environmentIds.map((environmentId) => ({ environmentId })),
    AuthTerminalReadScope,
  );
  const readableIds = environmentIds.filter((environmentId) => readable.has(environmentId));
  const encoded = useAtomValue(
    runningSubprocessTerminalsListAtom(environmentIdsKey(readableIds)),
    (results) => {
      const all: Array<RunningSubprocessTerminal> = [];
      for (const raw of results) {
        const parsed = JSON.parse(raw) as ReadonlyArray<RunningSubprocessTerminal>;
        for (const item of parsed) all.push(item);
      }
      return all.length === 0 ? "" : JSON.stringify(all);
    },
  );
  return encoded === ""
    ? EMPTY_RUNNING_SUBPROCESS_TERMINALS
    : (JSON.parse(encoded) as ReadonlyArray<RunningSubprocessTerminal>);
}

export async function closeWorkspaceTerminalTab(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
}): Promise<void> {
  await runAtomCommand(
    appAtomRegistry,
    terminalEnvironment.close,
    {
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        terminalId: input.terminalId,
      },
    },
    { reportFailure: false },
  );
}

export async function settleWorkspaceThread(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): Promise<void> {
  const threadRef = scopeThreadRef(input.environmentId, input.threadId);
  const shell = readThreadShell(threadRef);
  if (
    !shell ||
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    shell.settledOverride === "settled"
  ) {
    return;
  }
  const wokeAt = threadWokeAt(shell, { now: new Date().toISOString() });
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.settle,
    {
      environmentId: input.environmentId,
      input: { threadId: input.threadId },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success" && wokeAt !== null) {
    useUiStateStore.getState().markThreadVisited(scopedThreadKey(threadRef), wokeAt);
  }
}

export async function settleWorkspaceThreadsByKeys(
  threadKeys: ReadonlyArray<string>,
): Promise<void> {
  const unique = new Set(threadKeys);
  const tasks: Array<Promise<void>> = [];
  for (const key of unique) {
    const ref = parseScopedThreadKey(key);
    if (!ref) continue;
    tasks.push(settleWorkspaceThread(ref));
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

export function useProjectIssues(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  query: string,
  enabled: boolean,
) {
  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const targets = useMemo(() => {
    if (!enabled || !environmentId || !projectId) return [];
    return [
      {
        environmentId,
        input: {
          state: "open" as const,
          projectId,
          limit: 40,
          ...(debouncedQuery ? { query: debouncedQuery } : {}),
        },
      },
    ];
  }, [enabled, environmentId, projectId, debouncedQuery]);

  const list = useIssueList(targets);
  const issues = useMemo<ReadonlyArray<IssueListEntry>>(() => {
    if (!enabled || !projectId) return [];
    const seen = new Set<string>();
    const rows: IssueListEntry[] = [];
    for (const [, answer] of list.answers) {
      for (const issue of answer.entries) {
        if (issue.projectId !== projectId) continue;
        const k = `${issue.tracker}:${issue.host}:${issue.scope}:${issue.key}`;
        if (seen.has(k)) continue;
        seen.add(k);
        rows.push(issue);
      }
    }
    return rows;
  }, [enabled, projectId, list.answers]);

  return {
    issues,
    isPending: list.isPending,
    error: list.error,
    refresh: list.refresh,
  };
}

export function useIsNativeModalPage(): boolean {
  const pathname = useLocation({ select: (l) => l.pathname });
  return isAppModalPage(pathname);
}

export function useIsSidebarUtilityPage(): boolean {
  const pathname = useLocation({ select: (l) => l.pathname });
  return isSidebarUtilityPage(pathname);
}

export function usePrimaryKeybindings() {
  return useAtomValue(primaryServerKeybindingsAtom);
}

export function useWorkspaceVcsStatus(workspace: WorktreeWorkspace | null) {
  const statusAtom = useMemo(() => {
    if (!workspace) return NO_CHAT_GIT_STATUS_ATOM;
    const cwd = workspace.worktreePath ?? workspace.projectCwd;
    if (!cwd) return NO_CHAT_GIT_STATUS_ATOM;
    return chatGitStatusAtom(
      vcsEnvironment.status({
        environmentId: workspace.environmentId,
        input: { cwd: NonBlankString.make(cwd) },
      }),
    );
  }, [workspace]);

  return useAtomValue(statusAtom);
}

export function useOpenWorkspaceInEditor(workspace: WorktreeWorkspace | null) {
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const remote = useRemoteOpenState(workspace?.environmentId ?? null);
  const remoteCapableEditors = useRemoteCapableEditors();

  const localAvailableEditors = useMemo(() => {
    if (!workspace) return [];
    return serverConfigs.get(workspace.environmentId)?.availableEditors ?? [];
  }, [serverConfigs, workspace]);

  const effectiveEditors =
    remote.mode === "local-exec" ? localAvailableEditors : remoteCapableEditors;
  const [preferredEditor] = usePreferredEditor(effectiveEditors);

  const openLocalInEditor = useOpenInPreferredEditor(
    workspace?.environmentId ?? null,
    localAvailableEditors,
    workspace?.projectCwd,
  );

  const openWorkspace = useCallback(() => {
    if (!workspace) return;
    const targetPath = workspace.worktreePath ?? workspace.projectCwd;
    if (remote.mode === "remote-unavailable") return;
    if (remote.mode === "remote-links") {
      if (!preferredEditor) return;
      const url = buildRemoteOpenUrl({
        editor: preferredEditor,
        ...remote.host,
        absolutePath: targetPath,
        isFile: false,
      });
      if (url !== undefined) {
        void openRemoteEditorUrl(url);
      }
      return;
    }
    void openLocalInEditor(targetPath);
  }, [openLocalInEditor, preferredEditor, remote, workspace]);

  const canOpenInEditor =
    workspace !== null &&
    remote.mode !== "remote-unavailable" &&
    effectiveEditors.length > 0 &&
    (remote.mode === "local-exec" || preferredEditor !== null);

  return {
    canOpenInEditor,
    openWorkspace,
  };
}

const EMPTY_USAGE_SOURCES: UsageLimitSourceSnapshots = [];
const FALLBACK_ENV_ID = EnvironmentId.make("none");

export function useWorkspaceEnvironmentInfo(workspace: WorktreeWorkspace | null): {
  readonly label: string;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly hostPressure: HostPressureLevel | null;
} {
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const hostPressureMap = useAtomValue(environmentHostPressureAtom);
  const envId = workspace?.environmentId ?? null;
  const providers =
    useAtomValue(
      useMemo(() => serverEnvironment.providersValueAtom(envId ?? FALLBACK_ENV_ID), [envId]),
    ) ?? EMPTY_SERVER_PROVIDERS;

  const label = useMemo(() => {
    if (!envId) return "Local";
    const cfg = serverConfigs.get(envId);
    return cfg?.environment.label ?? "Local";
  }, [envId, serverConfigs]);

  const usageLimitSources = useMemo(() => {
    if (!envId) return EMPTY_USAGE_SOURCES;
    return serverConfigs.get(envId)?.usageLimitSources ?? EMPTY_USAGE_SOURCES;
  }, [envId, serverConfigs]);

  const hostPressure = useMemo<HostPressureLevel | null>(() => {
    if (!envId) return null;
    const p = hostPressureMap.get(envId);
    if (!p) return null;
    if (p.cpu === "severe" || p.memory === "severe" || p.io === "severe") {
      return "severe";
    }
    if (p.cpu === "elevated" || p.memory === "elevated" || p.io === "elevated") {
      return "elevated";
    }
    return "none";
  }, [envId, hostPressureMap]);

  return {
    label,
    usageLimitSources,
    providers,
    hostPressure,
  };
}

export interface WorkspaceScriptEntry {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly icon: ProjectScriptIcon;
  readonly runOnWorktreeCreate: boolean;
  readonly fromFile: boolean;
  readonly projectScript: ProjectScript | null;
  readonly fileScript: T3ProjectFileScript | null;
}

export function useWorkspaceScripts(workspace: WorktreeWorkspace | null): {
  readonly scripts: ReadonlyArray<WorkspaceScriptEntry>;
  readonly projectScripts: ReadonlyArray<ProjectScript>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly addScript: (
    input: NewProjectScriptInput,
    onActionCreated?: (scriptId: string) => void,
  ) => Promise<ProjectScriptActionResult>;
  readonly updateScript: (
    scriptId: string,
    input: NewProjectScriptInput,
    retryingCreation?: boolean,
  ) => Promise<ProjectScriptActionResult>;
  readonly deleteScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
} {
  const projects = useProjects();
  const [fileScripts, setFileScripts] = useState<ReadonlyArray<WorkspaceScriptEntry>>([]);

  const project = useMemo(() => {
    if (!workspace) return null;
    return (
      projects.find(
        (p) => p.environmentId === workspace.environmentId && p.id === workspace.projectId,
      ) ?? null
    );
  }, [projects, workspace]);

  const envId = workspace?.environmentId ?? FALLBACK_ENV_ID;
  const settings = useEnvironmentSettings(envId);
  const keybindings =
    useAtomValue(
      useMemo(() => serverEnvironment.configValueAtom(envId), [envId]),
      (config) => config?.keybindings,
    ) ?? DEFAULT_RESOLVED_KEYBINDINGS;

  const { saveProjectScript, updateProjectScript, deleteProjectScript } = useProjectScriptEditing({
    environmentId: envId,
    project,
    settings,
  });

  useEffect(() => {
    if (!workspace) {
      setFileScripts([]);
      return;
    }
    let cancelled = false;
    void readT3ProjectFile(workspace.environmentId, workspace.worktreePath ?? workspace.projectCwd)
      .then((file) => {
        if (cancelled) return;
        const next: WorkspaceScriptEntry[] = (file?.scripts ?? []).map((s, i) => ({
          id: `file:${i}:${s.name}`,
          name: s.name,
          command: s.command,
          icon: s.icon ?? "play",
          runOnWorktreeCreate: s.runOnWorktreeCreate === true,
          fromFile: true,
          projectScript: null,
          fileScript: s,
        }));
        setFileScripts(next);
      })
      .catch(() => {
        if (!cancelled) setFileScripts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  const projectScripts = useMemo(
    () => (project ? resolveProjectScripts(settings, project) : []),
    [settings, project],
  );

  const scripts = useMemo(() => {
    const merged: WorkspaceScriptEntry[] = [];
    const seenCommands = new Set<string>();
    const seenNames = new Set<string>();
    for (const s of projectScripts) {
      seenCommands.add(s.command);
      seenNames.add(s.name.toLowerCase());
      merged.push({
        id: s.id,
        name: s.name,
        command: s.command,
        icon: s.icon,
        runOnWorktreeCreate: s.runOnWorktreeCreate,
        fromFile: false,
        projectScript: s,
        fileScript: null,
      });
    }
    for (const s of fileScripts) {
      if (seenCommands.has(s.command) || seenNames.has(s.name.toLowerCase())) {
        continue;
      }
      merged.push(s);
    }
    return merged;
  }, [projectScripts, fileScripts]);

  return {
    scripts,
    projectScripts,
    keybindings,
    addScript: saveProjectScript,
    updateScript: updateProjectScript,
    deleteScript: deleteProjectScript,
  };
}

export function useWorkspaceGitActions(workspace: WorktreeWorkspace | null) {
  const cwd = workspace ? (workspace.worktreePath ?? workspace.projectCwd) : null;
  const actionStateAtom = useMemo(
    () =>
      vcsActionManager.stateAtom({
        environmentId: workspace?.environmentId ?? null,
        cwd,
      }),
    [workspace?.environmentId, cwd],
  );
  const actionState = useAtomValue(actionStateAtom);

  const refreshBranches = useCallback(async () => {
    if (!workspace || !cwd) return;
    await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshLocalStatusForPicker,
      {
        environmentId: workspace.environmentId,
        input: { cwd: NonBlankString.make(cwd) },
      },
      { reportFailure: false },
    );
  }, [workspace, cwd]);

  const listBranches = useCallback(async (): Promise<ReadonlyArray<VcsRef>> => {
    if (!workspace || !cwd) return [];
    const res = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.readRefs,
      {
        environmentId: workspace.environmentId,
        input: { cwd: NonBlankString.make(cwd), refKind: "local", limit: 60 },
      },
      { reportFailure: false },
    );
    return res._tag === "Success" ? res.value.refs : [];
  }, [workspace, cwd]);

  const switchBranch = useCallback(
    async (refName: string): Promise<string | null> => {
      if (!workspace || !cwd) return null;
      const res = await runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.switchRef,
        {
          environmentId: workspace.environmentId,
          input: {
            cwd: NonBlankString.make(cwd),
            refName: GitRefName.make(refName),
          },
        },
        { reportFailure: true },
      );
      if (res._tag !== "Success") return null;
      return res.value.refName ?? refName;
    },
    [workspace, cwd],
  );

  const createBranch = useCallback(
    async (refName: string): Promise<string | null> => {
      if (!workspace || !cwd) return null;
      const res = await runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.createRef,
        {
          environmentId: workspace.environmentId,
          input: {
            cwd: NonBlankString.make(cwd),
            refName: GitRefName.make(refName),
            switchRef: true,
          },
        },
        { reportFailure: true },
      );
      if (res._tag !== "Success") return null;
      return res.value.refName;
    },
    [workspace, cwd],
  );

  const runStackedAction = useCallback(
    async (action: GitStackedAction) => {
      if (!workspace || !cwd) return;
      const cmd = vcsActionManager.runStackedAction({
        environmentId: workspace.environmentId,
        cwd,
      });
      await runAtomCommand(
        appAtomRegistry,
        cmd,
        {
          action,
          actionId: `ws-git-${Date.now()}`,
          projectId: workspace.projectId,
          ...(workspace.threads[0]?.id ? { threadId: workspace.threads[0].id } : {}),
        },
        { reportFailure: true },
      );
    },
    [workspace, cwd],
  );

  return {
    actionState,
    refreshBranches,
    listBranches,
    switchBranch,
    createBranch,
    runStackedAction,
  };
}

export function useThreadContextWindow(threadRef: ScopedThreadRef | null) {
  const visibleItems = useThreadVisibleTurnItems(threadRef);
  const projection = useThreadProjection(threadRef);
  return useMemo(() => {
    if (!threadRef || !projection) return null;
    const activeProviderThreadId = projection.projection.thread.activeProviderThreadId;
    const activeProviderThread = activeProviderThreadId
      ? (projection.projection.providerThreads.find((pt) => pt.id === activeProviderThreadId) ??
        null)
      : null;
    return deriveLatestContextWindowSnapshot(visibleItems, null, activeProviderThread);
  }, [threadRef, visibleItems, projection]);
}

export interface SingleFileDiffData {
  readonly oldContents: string;
  readonly newContents: string;
  readonly oldPath: string;
  readonly newPath: string;
  readonly changeType: ReviewDiffChangeType;
  readonly sourceKind: ReviewDiffPreviewSourceKind;
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

export async function loadSingleFileDiffContents(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}): Promise<SingleFileDiffData | null> {
  const targetNorm = normalizeRelPath(input.relativePath);
  const cwdNonBlank = NonBlankString.make(input.cwd);

  const sourcesToTry: ReadonlyArray<"working-tree" | "branch-range"> = [
    "working-tree",
    "branch-range",
  ];

  for (const sourceKind of sourcesToTry) {
    const previewRes = await executeAtomQuery(
      appAtomRegistry,
      reviewEnvironment.diffPreview({
        environmentId: input.environmentId,
        input: {
          cwd: cwdNonBlank,
          sourceKind,
          metadataOnly: true,
        },
      }),
    );

    if (previewRes._tag === "Success") {
      for (const source of previewRes.value.sources) {
        const match = source.files?.find((f) => normalizeRelPath(f.path) === targetNorm);
        if (!match) continue;

        const changeType: ReviewDiffChangeType = match.changeType ?? "change";
        const oldPath = match.previousPath ?? match.path;
        const newPath = match.path;
        const contentsRes = await runAtomCommand(
          appAtomRegistry,
          reviewEnvironment.diffFileContents,
          {
            environmentId: input.environmentId,
            input: {
              cwd: cwdNonBlank,
              sourceKind: source.kind,
              changeType,
              baseRef: source.baseRef,
              headRef: source.headRef,
              oldPath,
              newPath,
            },
          },
          { reportFailure: false },
        );

        if (contentsRes._tag === "Success") {
          return {
            oldContents: contentsRes.value.oldContents,
            newContents: contentsRes.value.newContents,
            oldPath,
            newPath,
            changeType,
            sourceKind: source.kind,
          };
        }
      }
    }
  }

  // Fallback: try direct working-tree diffFileContents
  const fallbackRes = await runAtomCommand(
    appAtomRegistry,
    reviewEnvironment.diffFileContents,
    {
      environmentId: input.environmentId,
      input: {
        cwd: cwdNonBlank,
        sourceKind: "working-tree",
        changeType: "change",
        baseRef: null,
        headRef: null,
        oldPath: targetNorm,
        newPath: targetNorm,
      },
    },
    { reportFailure: false },
  );
  if (fallbackRes._tag === "Success") {
    return {
      oldContents: fallbackRes.value.oldContents,
      newContents: fallbackRes.value.newContents,
      oldPath: targetNorm,
      newPath: targetNorm,
      changeType: "change",
      sourceKind: "working-tree",
    };
  }
  return null;
}

export function useWorkspaceWorkingTreePreview(input: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | null;
  readonly enabled: boolean;
}): {
  readonly source: ReviewDiffPreviewSource | null;
  readonly workspaceMutationId: string | null;
  readonly isPending: boolean;
} {
  const { threadRef, cwd, enabled } = input;
  const workspaceMutationId = useWorkspaceMutationId(enabled ? threadRef : null);
  const gitStatusQuery = useEnvironmentQuery(
    enabled && cwd
      ? vcsEnvironment.status({
          environmentId: threadRef.environmentId,
          input: { cwd: NonBlankString.make(cwd) },
        })
      : null,
  );
  const statusRevision = workingTreeStatusRevision(gitStatusQuery.data);

  const previewAtom = useMemo(() => {
    if (!enabled || !cwd) return null;
    return revisionedQuery(
      reviewEnvironment.diffPreview({
        environmentId: threadRef.environmentId,
        input: {
          cwd: NonBlankString.make(cwd),
          sourceKind: "working-tree",
          metadataOnly: true,
        },
      }),
      workspaceMutationId ?? undefined,
      statusRevision === undefined ? {} : { detail: statusRevision },
    );
  }, [enabled, cwd, threadRef.environmentId, workspaceMutationId, statusRevision]);

  const previewQuery = useEnvironmentQuery(previewAtom);
  const liveSource = useMemo(
    () => previewQuery.data?.sources.find((s) => s.kind === "working-tree") ?? null,
    [previewQuery.data],
  );

  const scopeKey = `${threadRef.environmentId}:${threadRef.threadId}:${cwd ?? ""}`;
  const [retained, setRetained] = useState<{
    readonly scopeKey: string;
    readonly source: ReviewDiffPreviewSource | null;
  }>({ scopeKey, source: liveSource });

  useEffect(() => {
    if (retained.scopeKey !== scopeKey) {
      setRetained({ scopeKey, source: liveSource });
      return;
    }
    if (previewQuery.data !== null && previewQuery.error === null) {
      setRetained({ scopeKey, source: liveSource });
    }
  }, [scopeKey, liveSource, previewQuery.data, previewQuery.error, retained.scopeKey]);

  const source =
    previewQuery.data !== null && previewQuery.error === null
      ? liveSource
      : retained.scopeKey === scopeKey
        ? retained.source
        : null;

  return {
    source,
    workspaceMutationId,
    isPending: previewQuery.isPending,
  };
}

export async function loadWorkingTreeFileDiffContents(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly file: ReviewDiffFileStat;
  readonly baseRef: ReviewDiffPreviewSource["baseRef"];
  readonly headRef: ReviewDiffPreviewSource["headRef"];
}): Promise<SingleFileDiffData | null> {
  const cwdNonBlank = NonBlankString.make(input.cwd);
  const changeType: ReviewDiffChangeType = input.file.changeType ?? "change";
  const oldPath = input.file.previousPath ?? input.file.path;
  const newPath = input.file.path;

  const res = await runAtomCommand(
    appAtomRegistry,
    reviewEnvironment.diffFileContents,
    {
      environmentId: input.environmentId,
      input: {
        cwd: cwdNonBlank,
        sourceKind: "working-tree",
        changeType,
        baseRef: input.baseRef,
        headRef: input.headRef,
        oldPath,
        newPath,
      },
    },
    { reportFailure: false },
  );

  if (res._tag === "Success") {
    return {
      oldContents: res.value.oldContents,
      newContents: res.value.newContents,
      oldPath,
      newPath,
      changeType,
      sourceKind: "working-tree",
    };
  }

  return loadSingleFileDiffContents({
    environmentId: input.environmentId,
    cwd: input.cwd,
    relativePath: input.file.path,
  });
}

export async function runTerminalCommandInTab(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly command: string;
}): Promise<void> {
  const openRes = await runAtomCommand(
    appAtomRegistry,
    terminalEnvironment.open,
    {
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        terminalId: input.terminalId,
        cwd: NonBlankString.make(input.cwd),
        worktreePath: input.worktreePath ? NonBlankString.make(input.worktreePath) : null,
        cols: 120,
        rows: 30,
      },
    },
    { reportFailure: false },
  );
  if (openRes._tag !== "Success") return;
  await terminalInputWriter(
    JSON.stringify([input.environmentId, input.threadId, input.terminalId]),
  )(`${input.command}\r`, async (chunk, framing) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      terminalEnvironment.write,
      {
        environmentId: input.environmentId,
        input: {
          threadId: input.threadId,
          terminalId: input.terminalId,
          data: chunk,
          ...framing,
        },
      },
      { reportFailure: false },
    );
    if (framing?.plainWrite === "abort" && isLegacyPlainWriteAbort(result)) return true;
    return result._tag === "Success";
  });
}

export function usePromotedDraftRef(draftId: DraftId | null): ScopedThreadRef | null {
  return useComposerDraftStore((s) => (draftId ? s.getPromotedDraftRedirect(draftId) : null));
}

/**
 * Ensures a draft session exists in `useComposerDraftStore` for a Dockview pane
 * restored from localStorage (empty drafts are not persisted by upstream T3 Code).
 * Returns the promoted server ref if this draft was already promoted, or ensures
 * the draft session is registered so ChatView / DiffPanel never show "Select a thread".
 */
export function ensureWorkspaceDraftSession(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly workspaceKind: "main" | "worktree";
  readonly threadId: ThreadId;
  readonly draftId?: DraftId;
}): { readonly threadId: ThreadId; readonly draftId?: DraftId } {
  const store = useComposerDraftStore.getState();

  if (input.draftId) {
    const promoted = store.getPromotedDraftRedirect(input.draftId);
    if (promoted) {
      return { threadId: promoted.threadId };
    }
    const existing = store.getDraftSession(input.draftId);
    if (existing) {
      return { threadId: existing.threadId, draftId: input.draftId };
    }
    const projectRef = scopeProjectRef(input.environmentId, input.projectId);
    const logicalProjectKey = `${input.environmentId}:${input.projectId}:dock:${input.draftId}`;
    store.setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, input.draftId, {
      threadId: input.threadId,
      branch: input.branch,
      worktreePath: input.worktreePath,
      envMode: input.workspaceKind === "worktree" ? "worktree" : "local",
      workspaceExplicit: true,
    });
    return { threadId: input.threadId, draftId: input.draftId };
  }

  // No draftId: verify the referenced server thread still exists.
  const serverRef = scopeThreadRef(input.environmentId, input.threadId);
  const shell = readThreadShell(serverRef);
  if (shell) {
    return { threadId: input.threadId };
  }

  // Also check if a draft session already owns this threadId.
  const existingDraftId = store.getDraftIdByRef(serverRef);
  if (existingDraftId) {
    return { threadId: input.threadId, draftId: existingDraftId };
  }

  // Server thread is missing/deleted: re-bind to a fresh live draft in this worktree.
  const fresh = createStandaloneWorkspaceDraft({
    environmentId: input.environmentId,
    projectId: input.projectId,
    worktreePath: input.worktreePath,
    branch: input.branch,
    kind: input.workspaceKind,
  });
  return { threadId: fresh.threadId, draftId: fresh.draftId };
}

/**
 * Creates a standalone draft thread bound to a worktree workspace so it can be
 * mounted directly inside any Dockview pane without clobbering other panes.
 */
export function createStandaloneWorkspaceDraft(
  workspace: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
    readonly branch: string | null;
    readonly kind: "main" | "worktree";
  },
  initialPrompt?: string | null,
): { draftId: DraftId; threadId: ThreadId; environmentId: EnvironmentId } {
  const draftId = newDraftId();
  const threadId = newThreadId();
  const store = useComposerDraftStore.getState();
  const projectRef = scopeProjectRef(workspace.environmentId, workspace.projectId);
  const logicalProjectKey = `${workspace.environmentId}:${workspace.projectId}:dock:${draftId}`;
  store.setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId, {
    threadId,
    branch: workspace.branch,
    worktreePath: workspace.worktreePath,
    envMode: workspace.kind === "worktree" ? "worktree" : "local",
    workspaceExplicit: true,
  });
  if (initialPrompt?.trim()) {
    store.setPrompt(draftId, initialPrompt.trim());
  }
  return { draftId, threadId, environmentId: workspace.environmentId };
}

export function openAddProjectDialog(): void {
  openCommandPalette({ open: "add-project" });
}

export type WorkspaceThreadStatusKind =
  | "approval"
  | "input"
  | "plan"
  | "working"
  | "failed"
  | "completed";

export interface WorkspaceThreadStatus {
  readonly kind: WorkspaceThreadStatusKind;
  readonly label: string;
  readonly dotClass: string;
  readonly pulse: boolean;
}

export function deriveWorkspaceThreadStatus(
  thread: EnvironmentThreadShell | null,
  localLastVisitedAt: string | undefined,
): WorkspaceThreadStatus | null {
  if (!thread) return null;
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return {
      kind: "approval",
      label: "Pending approval",
      dotClass: "bg-amber-500",
      pulse: false,
    };
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return {
      kind: "input",
      label: "Waiting for input",
      dotClass: "bg-indigo-500",
      pulse: false,
    };
  }
  if (
    thread.remoteWorking ||
    (threadRuntimeIsActive(thread.runtime) && thread.blockedOnThreadWait !== true)
  ) {
    return {
      kind: "working",
      label: "Working",
      dotClass: "bg-sky-500",
      pulse: true,
    };
  }
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const statusInput = { ...thread, lastVisitedAt };
  if (hasUnseenRunFailure(statusInput)) {
    return {
      kind: "failed",
      label: "Failed",
      dotClass: "bg-red-500",
      pulse: false,
    };
  }
  if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) {
    return null;
  }
  if (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) {
    return {
      kind: "plan",
      label: "Plan ready",
      dotClass: "bg-violet-500",
      pulse: false,
    };
  }
  if (hasUnseenCompletion(statusInput)) {
    return {
      kind: "completed",
      label: "Finished",
      dotClass: "bg-emerald-500",
      pulse: false,
    };
  }
  return null;
}

export function useWorkspaceThreadStatus(
  threadRef: ScopedThreadRef | null,
): WorkspaceThreadStatus | null {
  const shell = useQuietThreadShell(threadRef);
  const key = threadRef ? scopedThreadKey(threadRef) : null;
  const localLastVisitedAt = useUiStateStore((s) =>
    key ? s.threadLastVisitedAtById[key] : undefined,
  );
  return useMemo(
    () => deriveWorkspaceThreadStatus(shell, localLastVisitedAt),
    [shell, localLastVisitedAt],
  );
}

export interface WorkspaceThreadItem {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly isWorking: boolean;
  readonly needsAttention: boolean;
  readonly hasFailed: boolean;
  readonly hasUnseenCompletion: boolean;
  readonly isSettled: boolean;
  readonly status: WorkspaceThreadStatus | null;
  readonly updatedAt: string;
  readonly pullRequestNumber: number | null;
  readonly pullRequestUrl: string | null;
}

export interface WorktreeWorkspace {
  readonly key: string;
  readonly kind: "main" | "worktree";
  readonly label: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly projectCwd: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly threads: ReadonlyArray<WorkspaceThreadItem>;
  readonly activeCount: number;
  readonly needsAttentionCount: number;
  readonly failedCount: number;
  readonly completedCount: number;
  readonly pullRequestNumber: number | null;
  readonly pullRequestUrl: string | null;
  readonly linkedIssue: PersistedWorkspaceIssueLink | null;
  readonly latestUpdatedAt: string;
}

export interface ProjectWorkspaceGroup {
  readonly key: string;
  readonly ref: ScopedProjectRef;
  readonly projectName: string;
  readonly projectCwd: string;
  readonly workspaces: ReadonlyArray<WorktreeWorkspace>;
}

const MAIN_WORKSPACE_SENTINEL = "__main__";

function pathBasename(input: string): string {
  const normalized = input.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || normalized;
}

function toThreadItem(
  thread: EnvironmentThreadShell,
  localLastVisitedAt: string | undefined,
): WorkspaceThreadItem {
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const linkedPr = thread.linkedPullRequest ?? thread.branchPullRequest ?? null;
  const fallbackPr = thread.pullRequests[0] ?? null;
  const status = deriveWorkspaceThreadStatus(thread, localLastVisitedAt);
  return {
    key: scopedThreadKey(ref),
    ref,
    id: thread.id,
    environmentId: thread.environmentId,
    projectId: thread.projectId,
    title: thread.title || "Untitled agent",
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    isWorking: status?.kind === "working",
    needsAttention:
      status?.kind === "approval" || status?.kind === "input" || status?.kind === "plan",
    hasFailed: status?.kind === "failed",
    hasUnseenCompletion: status?.kind === "completed",
    isSettled: thread.settledOverride === "settled",
    status,
    updatedAt: thread.updatedAt,
    pullRequestNumber: linkedPr?.number ?? fallbackPr?.number ?? null,
    pullRequestUrl: linkedPr?.url ?? fallbackPr?.url ?? null,
  };
}

function compareDescIso(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

function shortWorkspaceId(): string {
  return Math.random().toString(36).slice(2, 7);
}

export function useWorkspaceGroups(): ReadonlyArray<ProjectWorkspaceGroup> {
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const localLastVisitedAtById = useUiStateStore((s) => s.threadLastVisitedAtById);
  const persistedWorktrees = useWorkspaceRegistryStore((s) => s.worktrees);
  const removedKeys = useWorkspaceRegistryStore((s) => s.removedKeys);
  const projectOrder = useWorkspaceRegistryStore((s) => s.projectOrder);

  return useMemo(() => {
    const projectMap = new Map<string, EnvironmentProject>();
    for (const project of projects) {
      projectMap.set(`${project.environmentId}:${project.id}`, project);
    }

    const threadsByProjectAndWorktree = new Map<string, Map<string, WorkspaceThreadItem[]>>();

    for (const project of projects) {
      const pKey = `${project.environmentId}:${project.id}`;
      threadsByProjectAndWorktree.set(pKey, new Map());
    }

    for (const shell of threads) {
      if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
      const ref = scopeThreadRef(shell.environmentId, shell.id);
      if (isShownUnderParent(ref, shell.lineage, delegatedUnderParent)) continue;
      const pKey = `${shell.environmentId}:${shell.projectId}`;
      let worktreeMap = threadsByProjectAndWorktree.get(pKey);
      if (!worktreeMap) {
        worktreeMap = new Map();
        threadsByProjectAndWorktree.set(pKey, worktreeMap);
      }
      const wtKey = shell.worktreePath ?? MAIN_WORKSPACE_SENTINEL;
      let list = worktreeMap.get(wtKey);
      if (!list) {
        list = [];
        worktreeMap.set(wtKey, list);
      }
      const tKey = scopedThreadKey(ref);
      list.push(toThreadItem(shell, localLastVisitedAtById[tKey]));
    }

    // Merge persisted worktrees so created worktrees stay on the sidebar even with 0 threads.
    for (const entry of Object.values(persistedWorktrees)) {
      const pKey = `${entry.environmentId}:${entry.projectId}`;
      const worktreeMap = threadsByProjectAndWorktree.get(pKey);
      if (!worktreeMap) continue;
      if (!worktreeMap.has(entry.worktreePath)) {
        worktreeMap.set(entry.worktreePath, []);
      }
    }

    const groups: ProjectWorkspaceGroup[] = [];

    for (const project of projects) {
      const pKey = `${project.environmentId}:${project.id}`;
      const worktreeMap = threadsByProjectAndWorktree.get(pKey) ?? new Map();
      const workspaces: WorktreeWorkspace[] = [];

      if (!worktreeMap.has(MAIN_WORKSPACE_SENTINEL)) {
        worktreeMap.set(MAIN_WORKSPACE_SENTINEL, []);
      }

      for (const [wtKey, rawThreads] of worktreeMap.entries()) {
        const fullKey = `${pKey}:${wtKey}`;
        const isMain = wtKey === MAIN_WORKSPACE_SENTINEL;
        if (!isMain && removedKeys[fullKey]) {
          continue;
        }

        const sortedThreads = [...rawThreads].sort((a, b) => {
          if (a.isWorking !== b.isWorking) return a.isWorking ? -1 : 1;
          return compareDescIso(a.updatedAt, b.updatedAt);
        });

        const persisted = persistedWorktrees[fullKey];
        const primaryBranch =
          sortedThreads.find((t) => t.branch)?.branch ?? persisted?.branch ?? null;
        const prThread = sortedThreads.find((t) => t.pullRequestNumber !== null);
        const label = isMain
          ? (primaryBranch ?? "main checkout")
          : persisted?.name?.trim() || primaryBranch || pathBasename(wtKey);

        workspaces.push({
          key: fullKey,
          kind: isMain ? "main" : "worktree",
          label,
          environmentId: project.environmentId,
          projectId: project.id,
          projectName: project.title,
          projectCwd: project.workspaceRoot,
          worktreePath: isMain ? null : wtKey,
          branch: primaryBranch,
          threads: sortedThreads,
          activeCount: sortedThreads.filter((t) => t.isWorking).length,
          needsAttentionCount: sortedThreads.filter((t) => t.needsAttention).length,
          failedCount: sortedThreads.filter((t) => t.hasFailed).length,
          completedCount: sortedThreads.filter((t) => t.hasUnseenCompletion).length,
          pullRequestNumber: prThread?.pullRequestNumber ?? null,
          pullRequestUrl: prThread?.pullRequestUrl ?? null,
          linkedIssue: persisted?.linkedIssue ?? null,
          latestUpdatedAt: sortedThreads[0]?.updatedAt ?? persisted?.createdAt ?? "",
        });
      }

      workspaces.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "main" ? -1 : 1;
        if (a.activeCount !== b.activeCount) return b.activeCount - a.activeCount;
        return compareDescIso(a.latestUpdatedAt, b.latestUpdatedAt);
      });

      groups.push({
        key: pKey,
        ref: scopeProjectRef(project.environmentId, project.id),
        projectName: project.title,
        projectCwd: project.workspaceRoot,
        workspaces,
      });
    }

    if (projectOrder && projectOrder.length > 0) {
      const orderIndex = new Map(projectOrder.map((k, idx) => [k, idx]));
      groups.sort((a, b) => {
        const ai = orderIndex.get(a.key);
        const bi = orderIndex.get(b.key);
        if (ai !== undefined && bi !== undefined) return ai - bi;
        if (ai !== undefined) return -1;
        if (bi !== undefined) return 1;
        return 0;
      });
    }

    return groups;
  }, [
    projects,
    threads,
    delegatedUnderParent,
    localLastVisitedAtById,
    persistedWorktrees,
    removedKeys,
    projectOrder,
  ]);
}

export function useActiveWorkspaceSelection(groups: ReadonlyArray<ProjectWorkspaceGroup>): {
  activeThreadRef: ScopedThreadRef | null;
  activeThreadKey: string | null;
  activeDraftId: DraftId | null;
  activeWorkspace: WorktreeWorkspace | null;
} {
  const { shownTarget } = useShownThreadRouteTarget();
  const selectedWorkspaceKey = useWorkspaceRegistryStore((s) => s.selectedWorkspaceKey);
  const activeDraftId = shownTarget?.kind === "draft" ? shownTarget.draftId : null;
  const activeDraftSession = useComposerDraftStore((s) =>
    activeDraftId ? s.getDraftSession(activeDraftId) : null,
  );

  // Resolve a real ScopedThreadRef for BOTH server threads AND draft threads,
  // so Terminal / Diff / Files / Preview tabs work before sending the first message.
  const activeThreadRef = useMemo<ScopedThreadRef | null>(() => {
    if (shownTarget?.kind === "server") return shownTarget.threadRef;
    if (activeDraftSession) {
      return scopeThreadRef(activeDraftSession.environmentId, activeDraftSession.threadId);
    }
    return null;
  }, [shownTarget, activeDraftSession]);

  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;

  const activeWorkspace = useMemo(() => {
    if (activeThreadKey) {
      for (const group of groups) {
        for (const ws of group.workspaces) {
          if (ws.threads.some((t) => t.key === activeThreadKey)) {
            return ws;
          }
        }
      }
      // Child / subagent threads are excluded from ws.threads; keep the user in their
      // parent's (or matching) workspace rather than jumping to the first project.
      if (activeThreadRef) {
        const shell = readThreadShell(activeThreadRef);
        const parentRef = shell?.lineage.parentThreadId
          ? scopeThreadRef(activeThreadRef.environmentId, shell.lineage.parentThreadId)
          : null;
        if (parentRef) {
          const parentKey = scopedThreadKey(parentRef);
          for (const group of groups) {
            for (const ws of group.workspaces) {
              if (ws.threads.some((t) => t.key === parentKey)) {
                return ws;
              }
            }
          }
        }
        if (shell) {
          const targetKey = `${shell.environmentId}:${shell.projectId}:${shell.worktreePath ?? MAIN_WORKSPACE_SENTINEL}`;
          for (const group of groups) {
            const exact = group.workspaces.find((ws) => ws.key === targetKey);
            if (exact) return exact;
          }
        }
      }
    }
    if (activeDraftSession) {
      const targetKey = `${activeDraftSession.environmentId}:${activeDraftSession.projectId}:${activeDraftSession.worktreePath ?? MAIN_WORKSPACE_SENTINEL}`;
      for (const group of groups) {
        const exact = group.workspaces.find((ws) => ws.key === targetKey);
        if (exact) return exact;
      }
    }
    if (selectedWorkspaceKey) {
      for (const group of groups) {
        const found = group.workspaces.find((ws) => ws.key === selectedWorkspaceKey);
        if (found) return found;
      }
    }
    return groups[0]?.workspaces[0] ?? null;
  }, [groups, activeThreadKey, activeThreadRef, activeDraftSession, selectedWorkspaceKey]);

  return { activeThreadRef, activeThreadKey, activeDraftId, activeWorkspace };
}

export function useActiveThreadSurfaceState(threadRef: ScopedThreadRef | null): {
  activeRightPanel: RightPanelKind | null;
  terminalOpen: boolean;
} {
  const activeRightPanel = useRightPanelStore((state) =>
    threadRef ? selectActiveRightPanel(state.byThreadKey, threadRef) : null,
  );
  const terminalOpen = useTerminalUiStateStore((state) =>
    threadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalOpen
      : false,
  );
  return { activeRightPanel, terminalOpen };
}

/**
 * Resolves the unified ordered tabs for a workspace, merging live agent threads,
 * open drafts in this workspace, and any tool tabs (Diff, Files, Terminal, Preview)
 * in the user's custom order.
 */
export function useUnifiedWorkspaceTabs(
  workspace: WorktreeWorkspace | null,
  activeDraftId: DraftId | null,
  activeThreadRef: ScopedThreadRef | null,
): {
  tabs: ReadonlyArray<WorkspaceTabSpec>;
  activeTabId: string | null;
} {
  const layout = useWorkspaceTabsStore((s) =>
    workspace ? s.byWorkspaceKey[workspace.key] : undefined,
  );
  const activeDraftSession = useComposerDraftStore((s) =>
    activeDraftId ? s.getDraftSession(activeDraftId) : null,
  );
  const activeRightPanel = useRightPanelStore((s) =>
    activeThreadRef ? selectActiveRightPanel(s.byThreadKey, activeThreadRef) : null,
  );
  const rightPanelMaximized = useRightPanelStore((s) => {
    if (!activeThreadRef) return false;
    const entry = s.byThreadKey[scopedThreadKey(activeThreadRef)];
    return Boolean(entry?.isOpen && entry?.maximized);
  });

  return useMemo(() => {
    if (!workspace) return { tabs: [], activeTabId: null };

    const threadByKey = new Map(workspace.threads.map((t) => [t.key, t]));
    const savedTabs = layout?.tabs ?? [];
    const seenIds = new Set<string>();
    const merged: WorkspaceTabSpec[] = [];

    for (const tab of savedTabs) {
      if (tab.kind === "agent") {
        if (tab.draftId) {
          if (tab.draftId !== activeDraftId) continue;
          merged.push(tab);
          seenIds.add(tab.id);
          continue;
        }
        if (!tab.threadKey) continue;
        const liveThread = threadByKey.get(tab.threadKey);
        if (!liveThread) continue;
        merged.push({ ...tab, title: liveThread.title });
        seenIds.add(tab.id);
      } else {
        merged.push(tab);
        seenIds.add(tab.id);
      }
    }

    // Append any server threads in this worktree not yet in saved order.
    for (const thread of workspace.threads) {
      const id = `agent:${thread.key}`;
      if (seenIds.has(id)) continue;
      merged.push({
        id,
        kind: "agent",
        title: thread.title,
        threadKey: thread.key,
        placement: "full",
      });
      seenIds.add(id);
    }

    // Include the active draft as a real Agent tab so drafts appear in the bar before first message.
    if (activeDraftId && activeDraftSession) {
      const draftMatchesWorkspace =
        activeDraftSession.environmentId === workspace.environmentId &&
        activeDraftSession.projectId === workspace.projectId &&
        (activeDraftSession.worktreePath ?? null) === workspace.worktreePath;
      const draftTabId = `draft:${activeDraftId}`;
      if (draftMatchesWorkspace && !seenIds.has(draftTabId)) {
        merged.push({
          id: draftTabId,
          kind: "agent",
          title: "Agent",
          draftId: activeDraftId,
          placement: "full",
        });
        seenIds.add(draftTabId);
      }
    }

    // Derive active tab accurately from maximized right-panel or current route thread/draft.
    let resolvedActiveId: string | null = layout?.activeTabId ?? null;
    if (rightPanelMaximized && activeRightPanel) {
      const toolTab = merged.find((t) => t.kind === activeRightPanel);
      if (toolTab) resolvedActiveId = toolTab.id;
    } else if (activeDraftId && seenIds.has(`draft:${activeDraftId}`)) {
      resolvedActiveId = `draft:${activeDraftId}`;
    } else if (activeThreadRef) {
      const serverId = `agent:${scopedThreadKey(activeThreadRef)}`;
      if (seenIds.has(serverId)) resolvedActiveId = serverId;
    }

    if (!resolvedActiveId || !seenIds.has(resolvedActiveId)) {
      resolvedActiveId = merged[0]?.id ?? null;
    }

    return {
      tabs: merged,
      activeTabId: resolvedActiveId,
    };
  }, [
    workspace,
    layout,
    activeDraftId,
    activeDraftSession,
    activeThreadRef,
    activeRightPanel,
    rightPanelMaximized,
  ]);
}

async function resolveDefaultBaseRef(environmentId: EnvironmentId, cwd: string): Promise<string> {
  const result = await runAtomCommand(
    appAtomRegistry,
    vcsEnvironment.readRefs,
    {
      environmentId,
      input: {
        cwd: NonBlankString.make(cwd),
        limit: 50,
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success") {
    const preferred =
      result.value.refs.find((r) => r.isDefault) ??
      result.value.refs.find((r) => r.current) ??
      result.value.refs[0];
    if (preferred?.name) return preferred.name;
  }
  return "HEAD";
}

async function runWorktreeCreationScripts(input: {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly worktreePath: string;
  readonly threadId: ThreadId;
}): Promise<boolean> {
  const setupCommands: Array<{ name: string; command: string }> = [];

  const envSettings = appAtomRegistry.get(serverEnvironment.settingsValueAtom(input.environmentId));
  const resolvedScripts = envSettings
    ? resolveProjectScripts(envSettings, input.project)
    : input.project.scripts;

  for (const script of resolvedScripts) {
    if (script.runOnWorktreeCreate) {
      setupCommands.push({ name: script.name, command: script.command });
    }
  }

  try {
    const projectFile = await readT3ProjectFile(input.environmentId, input.project.workspaceRoot);
    if (projectFile?.scripts) {
      for (const script of projectFile.scripts) {
        if (
          script.runOnWorktreeCreate &&
          !setupCommands.some((s) => s.command === script.command)
        ) {
          setupCommands.push({ name: script.name, command: script.command });
        }
      }
    }
  } catch {
    // Ignore missing or unreadable t3.json
  }

  if (setupCommands.length === 0) return false;

  const terminalId = DEFAULT_TERMINAL_ID;
  const openRes = await runAtomCommand(
    appAtomRegistry,
    terminalEnvironment.open,
    {
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        terminalId,
        cwd: NonBlankString.make(input.worktreePath),
        worktreePath: NonBlankString.make(input.worktreePath),
        cols: 120,
        rows: 30,
      },
    },
    { reportFailure: false },
  );

  if (openRes._tag !== "Success") return false;

  const combinedCommand = setupCommands.map((s) => s.command).join(" && ");
  await runAtomCommand(
    appAtomRegistry,
    terminalEnvironment.write,
    {
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        terminalId,
        data: `${combinedCommand}\r`,
      },
    },
    { reportFailure: false },
  );

  return true;
}

export function useWorkspaceActions() {
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const [creatingProjectKey, setCreatingProjectKey] = useState<string | null>(null);
  const [removingWorkspaceKey, setRemovingWorkspaceKey] = useState<string | null>(null);

  const openThread = useCallback(
    (ref: ScopedThreadRef) => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(ref),
      });
    },
    [navigate],
  );

  const openDraft = useCallback(
    (draftId: DraftId) => {
      void navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(draftId),
      });
    },
    [navigate],
  );

  const openRoute = useCallback(
    (to: "/pull-requests" | "/issues" | "/settings" | "/usage" | "/") => {
      void navigate({ to });
    },
    [navigate],
  );

  const createWorktreeWorkspace = useCallback(
    async (
      projectRef: ScopedProjectRef,
      options?: {
        readonly name?: string;
        readonly branchName?: string;
        readonly baseRef?: string;
        readonly linkedIssue?: PersistedWorkspaceIssueLink | null;
        readonly seedPrompt?: string;
      },
    ): Promise<boolean> => {
      const pKey = `${projectRef.environmentId}:${projectRef.projectId}`;
      if (creatingProjectKey === pKey) return false;
      const project = readProjects().find(
        (p) => p.environmentId === projectRef.environmentId && p.id === projectRef.projectId,
      );
      if (!project) return false;

      setCreatingProjectKey(pKey);
      try {
        const baseRef =
          options?.baseRef?.trim() ||
          (await resolveDefaultBaseRef(projectRef.environmentId, project.workspaceRoot));
        const sanitizedBranch = options?.branchName
          ? sanitizeNewRefName(trimAsciiWhitespace(options.branchName))
          : "";
        const newBranch = sanitizedBranch || `ws/${shortWorkspaceId()}`;
        const customName = options?.name?.trim() || undefined;

        const created = await runAtomCommand(
          appAtomRegistry,
          vcsEnvironment.createWorktree,
          {
            environmentId: projectRef.environmentId,
            input: {
              cwd: NonBlankString.make(project.workspaceRoot),
              refName: GitRefName.make(baseRef),
              newRefName: GitRefName.make(newBranch),
              path: null,
            },
          },
          { reportFailure: true },
        );

        if (created._tag !== "Success") {
          return false;
        }

        const { path: worktreePath, refName: branch } = created.value.worktree;
        const trimmedSeedPrompt = options?.seedPrompt?.trim() || undefined;
        const workspaceKey = useWorkspaceRegistryStore.getState().registerWorktree({
          environmentId: projectRef.environmentId,
          projectId: projectRef.projectId,
          worktreePath,
          branch,
          ...(customName ? { name: customName } : {}),
          ...(options?.linkedIssue ? { linkedIssue: options.linkedIssue } : {}),
          ...(trimmedSeedPrompt ? { pendingInitialPrompt: trimmedSeedPrompt } : {}),
        });

        const draft = await handleNewThread(projectRef, {
          envMode: "worktree",
          worktreePath,
          branch,
          ...(trimmedSeedPrompt ? { prompt: trimmedSeedPrompt } : {}),
        });

        if (draft) {
          const ranSetup = await runWorktreeCreationScripts({
            environmentId: projectRef.environmentId,
            project,
            worktreePath,
            threadId: draft.threadId,
          });
          if (ranSetup) {
            const threadRef = scopeThreadRef(projectRef.environmentId, draft.threadId);
            useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
            useWorkspaceTabsStore.getState().ensureTab(
              workspaceKey,
              {
                id: "terminal",
                kind: "terminal",
                title: "Terminal",
                placement: "bottom",
              },
              false,
            );
          }
        }
        return true;
      } finally {
        setCreatingProjectKey(null);
      }
    },
    [creatingProjectKey, handleNewThread],
  );

  const addExistingWorktreeWorkspace = useCallback(
    async (
      projectRef: ScopedProjectRef,
      options: {
        readonly worktreePath: string;
        readonly branch: string;
        readonly name?: string;
      },
    ): Promise<boolean> => {
      const trimmedPath = options.worktreePath.trim();
      if (!trimmedPath) return false;
      const trimmedBranch = options.branch.trim() || pathBasename(trimmedPath);
      const customName = options.name?.trim() || undefined;

      useWorkspaceRegistryStore.getState().registerWorktree({
        environmentId: projectRef.environmentId,
        projectId: projectRef.projectId,
        worktreePath: trimmedPath,
        branch: trimmedBranch,
        ...(customName ? { name: customName } : {}),
      });

      await handleNewThread(projectRef, {
        envMode: "worktree",
        worktreePath: trimmedPath,
        branch: trimmedBranch,
      });
      return true;
    },
    [handleNewThread],
  );

  const removeWorktreeWorkspace = useCallback(async (workspace: WorktreeWorkspace) => {
    if (workspace.kind !== "worktree" || !workspace.worktreePath) return;
    const confirmed = window.confirm(`Remove worktree "${workspace.label}" from disk and sidebar?`);
    if (!confirmed) return;

    setRemovingWorkspaceKey(workspace.key);
    try {
      await runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.removeWorktree,
        {
          environmentId: workspace.environmentId,
          input: {
            cwd: NonBlankString.make(workspace.projectCwd),
            path: NonBlankString.make(workspace.worktreePath),
            force: true,
          },
        },
        { reportFailure: true },
      );
      const registryState = useWorkspaceRegistryStore.getState();
      const activeAgentStore = useWorkspaceActiveAgentStore.getState();
      const liveLayoutMap = activeAgentStore.layoutThreadKeysByLayoutKey;
      const subWorkspaces = registryState.subWorkspacesByWorktreeKey[workspace.key] ?? [];
      const threadKeysToSettle: string[] = [
        ...workspace.threads.map((t) => t.key),
        ...resolveSubWorkspaceThreadKeys(workspace.key, null, liveLayoutMap),
      ];
      for (const sub of subWorkspaces) {
        threadKeysToSettle.push(
          ...resolveSubWorkspaceThreadKeys(workspace.key, sub.id, liveLayoutMap),
        );
      }
      void settleWorkspaceThreadsByKeys(threadKeysToSettle);
      activeAgentStore.clearLayoutThreadKeys(buildWorkspaceLayoutKey(workspace.key, null));
      for (const sub of subWorkspaces) {
        activeAgentStore.clearLayoutThreadKeys(buildWorkspaceLayoutKey(workspace.key, sub.id));
      }

      const registryKey = buildWorktreeRegistryKey(
        workspace.environmentId,
        workspace.projectId,
        workspace.worktreePath,
      );
      registryState.removeWorktreeEntry(registryKey);
    } finally {
      setRemovingWorkspaceKey(null);
    }
  }, []);

  const createThreadInWorkspace = useCallback(
    (workspace: WorktreeWorkspace) => {
      useWorkspaceRegistryStore.getState().setSelectedWorkspaceKey(workspace.key);
      const projectRef = scopeProjectRef(workspace.environmentId, workspace.projectId);
      void handleNewThread(projectRef, {
        envMode: workspace.kind === "worktree" ? "worktree" : "local",
        worktreePath: workspace.worktreePath,
        branch: workspace.branch,
      });
    },
    [handleNewThread],
  );

  const applyTabVisual = useCallback(
    (workspace: WorktreeWorkspace, threadRef: ScopedThreadRef | null, tab: WorkspaceTabSpec) => {
      const rp = useRightPanelStore.getState();
      const term = useTerminalUiStateStore.getState();

      if (tab.kind === "agent") {
        if (tab.draftId) {
          openDraft(tab.draftId as DraftId);
          if (threadRef) {
            rp.setMaximized(threadRef, false);
          }
          return;
        }
        const target = workspace.threads.find((t) => t.key === tab.threadKey);
        if (target) {
          openThread(target.ref);
          rp.setMaximized(target.ref, false);
        }
        return;
      }

      if (!threadRef) return;

      if (tab.kind === "terminal") {
        if (tab.placement === "bottom") {
          rp.setMaximized(threadRef, false);
          term.setTerminalOpen(threadRef, true);
        } else {
          term.setTerminalOpen(threadRef, false);
          rp.openTerminal(threadRef, DEFAULT_TERMINAL_ID);
          rp.setMaximized(threadRef, tab.placement === "full");
        }
        return;
      }

      // diff | files | preview
      rp.open(threadRef, tab.kind);
      rp.setMaximized(threadRef, tab.placement === "full");
    },
    [openDraft, openThread],
  );

  const selectWorkspaceTab = useCallback(
    (workspace: WorktreeWorkspace, threadRef: ScopedThreadRef | null, tab: WorkspaceTabSpec) => {
      useWorkspaceTabsStore.getState().activateTab(workspace.key, tab.id);
      applyTabVisual(workspace, threadRef, tab);
    },
    [applyTabVisual],
  );

  const addWorkspaceTab = useCallback(
    (workspace: WorktreeWorkspace, threadRef: ScopedThreadRef | null, kind: WorkspaceTabKind) => {
      if (kind === "agent") {
        createThreadInWorkspace(workspace);
        return;
      }
      const titleMap: Record<Exclude<WorkspaceTabKind, "agent">, string> = {
        diff: "Diff",
        files: "Files",
        terminal: "Terminal",
        preview: "Preview",
      };
      const tab: WorkspaceTabSpec = {
        id: kind,
        kind,
        title: titleMap[kind],
        placement: kind === "terminal" ? "bottom" : "full",
      };
      useWorkspaceTabsStore.getState().ensureTab(workspace.key, tab, true);
      applyTabVisual(workspace, threadRef, tab);
    },
    [createThreadInWorkspace, applyTabVisual],
  );

  const closeWorkspaceTab = useCallback(
    (workspace: WorktreeWorkspace, threadRef: ScopedThreadRef | null, tab: WorkspaceTabSpec) => {
      useWorkspaceTabsStore.getState().closeTab(workspace.key, tab.id);
      if (!threadRef) return;
      if (tab.kind === "terminal") {
        useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
        useRightPanelStore.getState().close(threadRef);
      } else if (tab.kind !== "agent") {
        useRightPanelStore.getState().close(threadRef);
      }
    },
    [],
  );

  const positionWorkspaceTab = useCallback(
    (
      workspace: WorktreeWorkspace,
      threadRef: ScopedThreadRef | null,
      tab: WorkspaceTabSpec,
      placement: WorkspaceTabPlacement,
    ) => {
      useWorkspaceTabsStore.getState().setTabPlacement(workspace.key, tab.id, placement);
      applyTabVisual(workspace, threadRef, { ...tab, placement });
    },
    [applyTabVisual],
  );

  return {
    openThread,
    openRoute,
    createWorktreeWorkspace,
    addExistingWorktreeWorkspace,
    removeWorktreeWorkspace,
    createThreadInWorkspace,
    selectWorkspaceTab,
    addWorkspaceTab,
    closeWorkspaceTab,
    positionWorkspaceTab,
    creatingProjectKey,
    removingWorkspaceKey,
  };
}
