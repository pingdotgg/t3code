import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { contextMenuSourceOf } from "../contextMenuSource";
import {
  ClipboardApiUnavailableError,
  ClipboardWriteError,
  writeTextToClipboard,
} from "../hooks/useCopyToClipboard";
import * as Schema from "effect/Schema";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { readLocalApi } from "../localApi";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { msg, T, useGT, useMessages, plural, part as gtPart } from "gt-react";
import { m as resolveMessage } from "../i18n/messages";
import {
  ChevronDownIcon,
  FolderGit2Icon,
  FolderGitIcon,
  FolderIcon,
  GitBranchIcon,
  HistoryIcon,
  PlusIcon,
  ScaleIcon,
} from "lucide-react";
import {
  Fragment,
  type Ref,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  memo,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { useAtomValue } from "@effect/atom-react";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectPinButton } from "./ProjectPinButton";
import { useProject, useServerConfigs, useThreadShellsForProjectRefs } from "../state/entities";
import {
  ADD_TO_MACHINE_LABEL_CLASS,
  type EnvMode,
  type EnvironmentOption,
  readContextStripCompaction,
  resolveContextStripCompaction,
  type ContextStripCompaction,
  resolveCurrentWorkspaceLabel,
  resolveEnvModeLabel,
  resolveLockedWorkspaceLabel,
  resolvePreviousWorktreeLabel,
  resolvePreviousWorktreeSeed,
  type PreviousWorktreeSeed,
} from "./BranchToolbar.logic";
import {
  BranchToolbarBranchSelector,
  type BranchToolbarBranchSelectorHandle,
} from "./BranchToolbarBranchSelector";
import { openAddProjectToMachine } from "./AddProjectToMachineDialog";
import { type AddProjectTarget, useAddProjectTargets } from "../hooks/useAddProjectTargets";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { StartTruncatedPath } from "./StartTruncatedPath";
import { Badge } from "./ui/badge";
import { useRelativeTimeState } from "../hooks/useRelativeTimeState";
import { useConnectedEnvironmentIds } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { vcsEnvironment } from "../state/vcs";
import { PreviousWorktreeItemContent } from "./PreviousWorktreeItemContent";
import { WorktreeRepositoriesControl } from "./WorktreeRepositoriesControl";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "./chat/threadDetailsPanelStyles";
import { ComposerControl } from "./chat/ComposerControl";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "./ui/menu";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { ComposerSurface } from "./chat/ComposerSurface";
import { measureRestingComposerControls } from "./chat/restingComposerControlsMeasurement";
import { contextStripGroupWidth } from "./contextStripMeasurement";
import {
  resolveRestingComposerControlsMinimumWidth,
  resolveRestingComposerControlsNarrowestWidth,
} from "./composerFooterLayout";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { cn } from "~/lib/utils";

import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const isClipboardApiUnavailableError = Schema.is(ClipboardApiUnavailableError);
const isClipboardWriteError = Schema.is(ClipboardWriteError);

export interface BranchToolbarHandle {
  openBranchPicker: () => void;
  focusBranchPicker: () => void;
  usePreviousWorktree: () => void;
}

interface BranchToolbarProps {
  layout?: "composer" | "panel";
  onOpenWorkspaceDetails?: (() => void) | undefined;
  panelSection?: "all" | "workspace" | "branch";
  forceNewWorktree?: boolean;
  ref?: Ref<BranchToolbarHandle>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  worktreePath: string | null;
  isServerThread: boolean;
  /** Offers the workspace choice: the project folder is a repository or tracks one. */
  showGitControls: boolean;
  /** False when the project folder has no branch of its own to pick. Defaults to `showGitControls`. */
  showBranchControls?: boolean;
  draftId?: DraftId;
  onEnvModeChange: (mode: EnvMode) => void;
  envMode: EnvMode;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest?: () => void;
  /** Shown at the end of the composer strip, such as the new thread's permissions. */
  trailing?: ReactNode;
  afterBranch?: ReactNode;
  availableEnvironments?: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  /** The thread's machine is offline or reconnecting. */
  environmentUnavailable?: boolean;
  /** Panel only: where the branch picker renders the thread's PR rows. */
  panelPrRowsContainer?: HTMLElement | null;
  /** Panel-only actions that belong to the environment, such as opening its editor. */
  panelEnvironmentActions?: ReactNode;
}

interface WorkspaceMenuProps {
  branch?: {
    label: string;
    disabled: boolean;
    open: boolean;
    focusSearch: boolean;
    onOpenChange: (open: boolean) => void;
    children: ReactNode;
    onContextMenu: (event: ReactMouseEvent) => void;
  };
  forceNewWorktree: boolean;
  envModeLocked: boolean;
  environmentId: EnvironmentId;
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  onEnvModeChange: (mode: EnvMode) => void;
  workspaceRoot: string;
  previousWorktree: PreviousWorktreeSeed | null;
  onUsePreviousWorktree: () => void;
}

interface MachineMenuProps {
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[] | undefined;
  showEnvironmentPicker: boolean;
  onEnvironmentChange: ((environmentId: EnvironmentId) => void) | undefined;
  environmentUnavailable: boolean;
  addTargets: readonly AddProjectTarget[];
  onAddToMachine: (environmentId: EnvironmentId) => void;
}

/** "2h ago · 3 files changed" for the previous worktree row; the count is read while open. */
function PreviousWorktreeMeta({
  environmentId,
  worktree,
}: {
  environmentId: EnvironmentId;
  worktree: PreviousWorktreeSeed;
}) {
  const status = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId, input: { cwd: worktree.worktreePath } }),
  );
  const gt = useGT();
  const changedFiles = status.data?.isRepo ? status.data.workingTree.files.length : null;
  const relative = useRelativeTimeState(worktree.updatedAt);
  const age = relative.status === "relative" ? relative.label : "";
  const parts = [
    age,
    changedFiles === null
      ? null
      : changedFiles === 0
        ? gt`no changes`
        : gt`${plural(
            { count: changedFiles },
            {
              one: gtPart`${{ count: changedFiles }} file changed`,
              other: gtPart`${{ count: changedFiles }} files changed`,
            },
          )}`,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? (
    <span className="flex shrink-0 flex-col items-end gap-0.5 text-meta text-dim-foreground">
      {parts.map((part) => (
        <span key={part}>{part}</span>
      ))}
    </span>
  ) : null;
}

/** The composer's workspace and branch chip. Machines have their own chip, `MachineMenu`. */
const WorkspaceMenu = memo(function WorkspaceMenu({
  branch,
  forceNewWorktree,
  envModeLocked,
  environmentId,
  effectiveEnvMode,
  activeWorktreePath,
  onEnvModeChange,
  workspaceRoot,
  previousWorktree,
  onUsePreviousWorktree,
}: WorkspaceMenuProps) {
  const gt = useGT();
  const m = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const open = branch?.open ?? workspaceOpen;
  const setOpen = branch?.onOpenChange ?? setWorkspaceOpen;
  const inWorktree = forceNewWorktree || effectiveEnvMode === "worktree" || activeWorktreePath;
  const WorkspaceIcon = inWorktree ? FolderGit2Icon : GitBranchIcon;
  const workspaceLabel = forceNewWorktree
    ? resolveEnvModeLabel("worktree", m)
    : envModeLocked
      ? resolveLockedWorkspaceLabel(activeWorktreePath, effectiveEnvMode, m)
      : effectiveEnvMode === "worktree"
        ? resolveEnvModeLabel("worktree", m)
        : resolveCurrentWorkspaceLabel(activeWorktreePath, m);
  const icon = <WorkspaceIcon aria-hidden className="size-3 shrink-0" />;

  if (envModeLocked && !branch) {
    return (
      <SharedTooltipTrigger
        render={
          <span
            // The chips' 12px medium label at every size: caption on phones, meta above.
            className="inline-flex h-7 min-w-0 shrink-0 items-center gap-1.25 border border-transparent px-2 text-caption text-muted-foreground sm:h-5.5 sm:text-meta"
            data-composer-context-control
            aria-label={workspaceLabel}
          />
        }
        label={workspaceLabel}
      >
        {icon}
        <ComposerContextLabel>{workspaceLabel}</ComposerContextLabel>
      </SharedTooltipTrigger>
    );
  }

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(nextOpen) => {
        if (nextOpen) {
          popupRef.current
            ?.querySelector<HTMLElement>(
              branch?.focusSearch
                ? 'input[role="combobox"]'
                : '[data-composer-workspace] [aria-checked="true"]',
            )
            ?.focus();
        }
      }}
      modal={false}
    >
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={<ComposerControl size="xs" />}
            data-pressed={open ? "" : undefined}
            className={branch ? "min-w-0 max-w-full" : envModeLocked ? "ps-2 pe-0.5" : "ps-2"}
            aria-label={
              branch
                ? gt`Branch and workspace: ${{ branch: branch.label }}`
                : gt`Workspace: ${{ workspace: workspaceLabel }}`
            }
            onContextMenu={branch?.onContextMenu}
            data-composer-context-control
            data-composer-shortcut={envModeLocked ? undefined : "composer.workspace"}
          />
        }
        label={
          <span className="flex flex-col gap-0.5">
            {branch ? <span>{branch.label}</span> : null}
            <span>{workspaceLabel}</span>
          </span>
        }
      >
        {icon}
        {envModeLocked && !branch ? null : (
          <>
            <ComposerContextLabel compact={branch ? "truncate" : "hide"}>
              {branch ? (
                <MiddleTruncate value={branch.label} variant="cap-aligned" className="w-full" />
              ) : (
                workspaceLabel
              )}
            </ComposerContextLabel>
            <ChevronDownIcon
              aria-hidden
              data-composer-chevron
              className="size-2.5 shrink-0 text-muted-foreground"
            />
          </>
        )}
      </SharedTooltipTrigger>
      <MenuPopup
        ref={popupRef}
        spacing="relaxed"
        align="start"
        side="top"
        // Workspace choices and paths need a consistent width regardless of the chip label.
        className="w-90"
        {...composerFloatingLayerProps}
        data-composer-run-context
      >
        <MenuGroup data-composer-workspace>
          <MenuGroupLabel>
            <T>Workspace</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={effectiveEnvMode}
            onValueChange={(value) => onEnvModeChange(value as EnvMode)}
          >
            <MenuRadioItem disabled={envModeLocked || forceNewWorktree} value="local" closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                {activeWorktreePath ? (
                  <FolderGitIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                )}
                <span className="shrink-0">
                  {resolveCurrentWorkspaceLabel(activeWorktreePath, m)}
                </span>
                <StartTruncatedPath
                  path={activeWorktreePath ?? workspaceRoot}
                  className="min-w-0 flex-1 pe-2 text-meta text-dim-foreground"
                />
              </span>
            </MenuRadioItem>
            <MenuRadioItem disabled={envModeLocked} value="worktree" closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <FolderGit2Icon className="size-4 shrink-0 text-muted-foreground" />
                <span className="shrink-0">{resolveEnvModeLabel("worktree", m)}</span>
                <span className="min-w-0 truncate text-meta text-dim-foreground">
                  {forceNewWorktree
                    ? gt`Each model starts in its own worktree.`
                    : gt`Starts in a fresh worktree.`}
                </span>
              </span>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        {previousWorktree ? (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Previous worktree</T>
            </MenuGroupLabel>
            <MenuItem disabled={envModeLocked} onClick={onUsePreviousWorktree}>
              <HistoryIcon />
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="min-w-0 truncate">
                  {previousWorktree.branch ?? previousWorktree.worktreePath}
                </span>
                {open ? (
                  <PreviousWorktreeMeta environmentId={environmentId} worktree={previousWorktree} />
                ) : null}
              </span>
            </MenuItem>
          </MenuGroup>
        ) : null}
        {branch ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>
                {inWorktree && !activeWorktreePath
                  ? gt({ context: "git ref a new worktree starts from" })`Base ref`
                  : gt({ context: "git branch" })`Branch`}
              </MenuGroupLabel>
            </MenuGroup>
            <div
              className="flex min-h-0 flex-col"
              inert={branch.disabled}
              aria-busy={branch.disabled}
              onKeyDown={(event) => {
                if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation();
              }}
            >
              {branch.children}
            </div>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});

/** The composer's machine chip, shown on remote threads: only the machines to run on. */
const MachineMenu = memo(function MachineMenu({
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  availableEnvironments,
  showEnvironmentPicker,
  onEnvironmentChange,
  environmentUnavailable,
  addTargets,
  onAddToMachine,
}: MachineMenuProps) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const popupRef = useRef<HTMLDivElement>(null);
  const activeEnvironment = availableEnvironments?.find(
    (env) => env.environmentId === environmentId,
  );
  const environmentLabel = autoEnvironmentLabel ?? activeEnvironment?.label ?? environmentId;
  const canPickEnvironment = (showEnvironmentPicker && !envLocked) || addTargets.length > 0;
  const icon = autoEnvironmentLabel ? (
    <ScaleIcon aria-hidden className="size-3 shrink-0" />
  ) : (
    <EnvironmentMachineIcon
      kind={activeEnvironment?.machine ?? "server"}
      className="size-3 shrink-0"
    />
  );
  const tooltipLabel = environmentUnavailable
    ? gt`${{ environment: environmentLabel }} (offline)`
    : environmentLabel;

  if (!canPickEnvironment) {
    return (
      <SharedTooltipTrigger
        render={
          <span
            className={cn(
              "inline-flex h-7 max-w-[48%] shrink-0 items-center justify-start gap-1.5 rounded-md border border-transparent ps-2 pe-1.75 text-meta text-dim-foreground sm:h-6",
              environmentUnavailable && "text-warning-foreground",
            )}
            aria-label={gt`Run on: ${{ environment: environmentLabel }}`}
            data-composer-context-control
          />
        }
        label={tooltipLabel}
      >
        {icon}
        <ComposerContextLabel>{environmentLabel}</ComposerContextLabel>
      </SharedTooltipTrigger>
    );
  }

  return (
    <Menu
      onOpenChangeComplete={(nextOpen) => {
        if (nextOpen) {
          popupRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
        }
      }}
      modal={false}
    >
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={<ComposerControl size="xs" />}
            className={cn(
              "max-w-full shrink-0",
              environmentUnavailable && "text-warning-foreground",
            )}
            aria-label={gt`Run on: ${{ environment: environmentLabel }}`}
            data-composer-context-control
            data-composer-shortcut="composer.host"
          />
        }
        label={tooltipLabel}
      >
        {icon}
        <ComposerContextLabel>{environmentLabel}</ComposerContextLabel>
        <ChevronDownIcon
          aria-hidden
          data-composer-chevron
          className="size-2.5 shrink-0 text-muted-foreground"
        />
      </SharedTooltipTrigger>
      <MenuPopup
        ref={popupRef}
        spacing="relaxed"
        align="start"
        side="top"
        className="w-72"
        {...composerFloatingLayerProps}
        data-composer-run-context
      >
        <MenuGroup>
          <MenuGroupLabel>
            <T>Run on</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={autoEnvironmentLabel ? "auto" : environmentId}
            onValueChange={(value) =>
              value === "auto"
                ? onAutoEnvironment?.()
                : onEnvironmentChange?.(value as EnvironmentId)
            }
          >
            {availableEnvironments?.map((env) => (
              <MenuRadioItem
                key={env.environmentId}
                disabled={
                  envLocked || (!onEnvironmentChange && env.environmentId !== environmentId)
                }
                value={env.environmentId}
                closeOnClick
              >
                <span className="flex min-w-0 items-center gap-2">
                  <EnvironmentMachineIcon
                    kind={env.machine}
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0 flex-1 truncate">{env.label}</span>
                  {env.isPrimary ? null : connectedEnvironmentIds.includes(env.environmentId) ? (
                    <Badge variant="success">
                      <T>Online</T>
                    </Badge>
                  ) : (
                    <Badge variant="unavailable">
                      <T>Offline</T>
                    </Badge>
                  )}
                </span>
              </MenuRadioItem>
            ))}
            {onAutoEnvironment && (
              <MenuRadioItem
                value="auto"
                disabled={envLocked}
                closeOnClick
                onClick={() => {
                  if (autoEnvironmentLabel) onAutoEnvironment?.();
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ScaleIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="shrink-0">{autoEnvironmentLabel ?? gt`Auto balance`}</span>
                  <span className="min-w-0 truncate text-meta text-dim-foreground">
                    <T>Least busy machine</T>
                  </span>
                </span>
              </MenuRadioItem>
            )}
          </MenuRadioGroup>
          {addTargets.length > 0 ? (
            <MenuSub>
              <MenuSubTrigger>
                <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                  <PlusIcon className="size-3" />
                  <span className="min-w-0 truncate">
                    <T>Add to another machine</T>
                  </span>
                </span>
              </MenuSubTrigger>
              <MenuSubPopup {...composerFloatingLayerProps}>
                {addTargets.map((target) => (
                  <MenuItem
                    key={target.environmentId}
                    onClick={() => onAddToMachine(target.environmentId)}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <EnvironmentMachineIcon kind={target.machine} className="size-3" />
                      <span className="min-w-0 truncate">{target.label}</span>
                    </span>
                  </MenuItem>
                ))}
              </MenuSubPopup>
            </MenuSub>
          ) : null}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
});

/** The thread panel's run-context row: machine, workspace, and a copy-path context menu. */
function showWorkspaceContextMenu(event: ReactMouseEvent, workspacePath: string) {
  const api = readLocalApi();
  if (!api) return;
  event.preventDefault();
  event.stopPropagation();
  void api.contextMenu
    .show(
      [{ id: "copy-path", label: resolveMessage(msg("Copy full path")), icon: "copy" }],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    )
    .then((action) => {
      if (action !== "copy-path") return;
      const clipboardPath = formatFilePathForClipboard(workspacePath);
      void writeTextToClipboard(clipboardPath, {
        target: "workspace path",
        unavailableMessage: msg("Clipboard API is unavailable while copying workspace path."),
        failureMessage: msg("Failed to copy workspace path to the clipboard."),
      }).then(undefined, (error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: resolveMessage(msg("Failed to copy path")),
            description: isClipboardApiUnavailableError(error)
              ? resolveMessage(msg("Clipboard API is unavailable while copying workspace path."))
              : isClipboardWriteError(error)
                ? resolveMessage(msg("Failed to copy workspace path to the clipboard."))
                : (thrownErrorMessage(error, resolveMessage) ??
                  resolveMessage(msg("An error occurred."))),
          }),
        );
      });
    });
}

interface RunContextSelectorProps {
  displayMode?: "toolbar" | "panel";
  panelEnvironmentActions?: ReactNode;
  workspaceRoot?: string;
  forceNewWorktree: boolean;
  /** False when the folder has no repository a worktree could come from. */
  offersWorkspaceModes: boolean;
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  envModeLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[] | undefined;
  showEnvironmentPicker: boolean;
  showEnvironmentIndicator: boolean;
  onEnvironmentChange: ((environmentId: EnvironmentId) => void) | undefined;
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  onEnvModeChange: (mode: EnvMode) => void;
  previousWorktreeLabel: string | null;
  previousWorktreeBranch: string | null;
  onUsePreviousWorktree: () => void;
  addTargets: readonly AddProjectTarget[];
  onAddToMachine: (environmentId: EnvironmentId) => void;
  /** A scratch thread with no project: the row names the folder as "No project". */
  noProject?: boolean;
  /** Panel only: the machine row lists Run on, the workspace row lists the workspace modes. */
  section?: "machine" | "workspace";
}

export const RunContextSelector = memo(function RunContextSelector({
  displayMode = "toolbar",
  section,
  panelEnvironmentActions,
  workspaceRoot,
  forceNewWorktree: requestedForceNewWorktree,
  offersWorkspaceModes,
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  envModeLocked,
  environmentId,
  availableEnvironments,
  showEnvironmentPicker,
  showEnvironmentIndicator,
  onEnvironmentChange,
  effectiveEnvMode: requestedEnvMode,
  activeWorktreePath,
  onEnvModeChange,
  previousWorktreeLabel,
  previousWorktreeBranch,
  onUsePreviousWorktree,
  addTargets,
  onAddToMachine,
  noProject = false,
}: RunContextSelectorProps) {
  const gt = useGT();
  const m = useMessages();
  const [menuOpen, setMenuOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const composerFloatingLayerProps = useComposerMenuProps();
  const orderedEnvironments = useOrderWhileOpen(
    availableEnvironments ?? [],
    (env) => env.environmentId,
    menuOpen,
  );
  const activeEnvironment =
    availableEnvironments?.find((env) => env.environmentId === environmentId) ?? null;
  // A folder no worktree can come from runs threads in place, whatever mode was requested.
  const forceNewWorktree = offersWorkspaceModes && requestedForceNewWorktree;
  const effectiveEnvMode = offersWorkspaceModes ? requestedEnvMode : "local";
  const WorkspaceIcon = noProject
    ? FolderIcon
    : effectiveEnvMode === "worktree"
      ? FolderGit2Icon
      : activeWorktreePath && offersWorkspaceModes
        ? FolderGitIcon
        : FolderIcon;
  const workspaceLabel = noProject
    ? gt`No project`
    : forceNewWorktree
      ? resolveEnvModeLabel("worktree", m)
      : envModeLocked
        ? resolveLockedWorkspaceLabel(activeWorktreePath, effectiveEnvMode, m)
        : effectiveEnvMode === "worktree"
          ? resolveEnvModeLabel("worktree", m)
          : resolveCurrentWorkspaceLabel(activeWorktreePath, m);
  const isPanel = displayMode === "panel";
  const workspaceModesLocked = envModeLocked || !offersWorkspaceModes;
  const isLocked = isPanel
    ? section === "workspace" && workspaceModesLocked
    : envLocked || workspaceModesLocked;
  const workspacePath =
    forceNewWorktree || (effectiveEnvMode === "worktree" && !activeWorktreePath)
      ? null
      : (activeWorktreePath ?? workspaceRoot);
  const runOnEnvironments =
    section !== "workspace" &&
    ((showEnvironmentPicker && onEnvironmentChange) || addTargets.length > 0)
      ? availableEnvironments
      : undefined;
  const showWorkspaceGroup = section !== "machine" && offersWorkspaceModes;
  const showPathGroup = isPanel && workspacePath !== null && section !== "workspace";
  const environmentActions = isPanel && section !== "workspace" ? panelEnvironmentActions : null;
  const runContextLabel =
    section === "workspace"
      ? gt`Workspace: ${{ workspace: workspaceLabel }}`
      : section === "machine"
        ? gt`Run on: ${{ environment: autoEnvironmentLabel ?? activeEnvironment?.label ?? gt`Run on` }}`
        : gt`Run context: ${{
            context: [autoEnvironmentLabel ?? activeEnvironment?.label, workspaceLabel]
              .filter(Boolean)
              .join(", "),
          }}`;
  const handleContextMenu = (event: ReactMouseEvent) => {
    if (isPanel && workspacePath) {
      showWorkspaceContextMenu(event, workspacePath);
    }
  };
  const workspaceIcon = (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={
        isPanel
          ? forceNewWorktree && !noProject
            ? gt`Each model starts in its own worktree.`
            : (workspacePath ?? workspaceLabel)
          : workspaceLabel
      }
    >
      <WorkspaceIcon className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0"} />
    </SharedTooltipTrigger>
  );
  const environmentIcon = (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={autoEnvironmentLabel ?? activeEnvironment?.label ?? gt`Run on`}
    >
      {autoEnvironmentLabel ? (
        <ScaleIcon
          className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0"}
          aria-hidden="true"
        />
      ) : (
        <EnvironmentMachineIcon
          kind={activeEnvironment?.machine ?? "server"}
          // Wide machine glyphs need a little more box to match the square row icons.
          className={
            isPanel ? cn(THREAD_DETAILS_PANEL_ICON_CLASS, "-mx-px size-4.5") : "size-3 shrink-0"
          }
        />
      )}
    </SharedTooltipTrigger>
  );
  const icon = showEnvironmentIndicator ? environmentIcon : workspaceIcon;
  const triggerContent = (
    <>
      {isPanel ? (
        section === "workspace" ? (
          <WorkspaceIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        ) : autoEnvironmentLabel ? (
          <ScaleIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        ) : (
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className={THREAD_DETAILS_PANEL_ICON_CLASS}
          />
        )
      ) : (
        icon
      )}
      <ComposerContextLabel displayMode={displayMode}>
        {section === "workspace"
          ? workspaceLabel
          : (autoEnvironmentLabel ??
            (isPanel || showEnvironmentIndicator
              ? (activeEnvironment?.label ?? gt`Run on`)
              : workspaceLabel))}
      </ComposerContextLabel>
    </>
  );
  const hasMenuContent =
    showPathGroup ||
    runOnEnvironments !== undefined ||
    showWorkspaceGroup ||
    Boolean(environmentActions);

  if (isLocked || !hasMenuContent) {
    const row = (
      <span
        className={cn(
          isPanel
            ? THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS
            : "inline-flex h-7 min-w-0 max-w-[48%] flex-initial items-center justify-start gap-1 rounded-md border border-transparent ps-2 pe-1.75 text-meta text-dim-foreground sm:h-6",
        )}
        onContextMenu={handleContextMenu}
        aria-label={isPanel ? runContextLabel : undefined}
        data-composer-context-control
      >
        {triggerContent}
      </span>
    );
    return isPanel ? (
      <Tooltip>
        <TooltipTrigger render={row} tabIndex={-1} />
        <TooltipPopup>{workspacePath ?? workspaceLabel}</TooltipPopup>
      </Tooltip>
    ) : (
      row
    );
  }

  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger
        render={isPanel ? <ThreadDetailsControl /> : <ComposerControl size="xs" />}
        className={isPanel ? undefined : "min-w-0 max-w-[48%] flex-initial justify-start"}
        onContextMenu={handleContextMenu}
        onMouseDownCapture={
          isPanel
            ? (event) => {
                if (event.button !== 0 || event.ctrlKey) event.stopPropagation();
              }
            : undefined
        }
        aria-label={isPanel ? runContextLabel : undefined}
        data-composer-context-control
        data-composer-shortcut={[
          showEnvironmentPicker && !envLocked ? "composer.host" : "",
          !workspaceModesLocked ? "composer.workspace" : "",
        ].join(" ")}
      >
        {triggerContent}
        {isPanel ? (
          <ChevronDownIcon className="ms-auto size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
      </MenuTrigger>
      <MenuPopup
        align="start"
        side={isPanel ? "right" : "top"}
        collisionAvoidance={
          isPanel ? { side: "flip", align: "shift", fallbackAxisSide: "end" } : undefined
        }
        className={
          isPanel
            ? "w-(--anchor-width)"
            : previousWorktreeLabel
              ? "w-[min(21rem,calc(100vw-2rem))]"
              : undefined
        }
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (env) => env.environmentId,
            (env) => setEnvironmentPinned(env.environmentId, !env.pinned),
          )
        }
        {...(!isPanel ? composerFloatingLayerProps : {})}
      >
        {showPathGroup ? (
          <MenuGroup>
            <MenuGroupLabel>{activeEnvironment?.label ?? gt`Environment`}</MenuGroupLabel>
            <div className="px-2 py-1 text-caption text-muted-foreground break-all">
              {workspacePath}
            </div>
          </MenuGroup>
        ) : null}
        {runOnEnvironments ? (
          <>
            <MenuGroup>
              <MenuGroupLabel>
                <T>Run on</T>
              </MenuGroupLabel>
              <MenuRadioGroup
                value={autoEnvironmentLabel ? "auto" : environmentId}
                onValueChange={(value) =>
                  value === "auto"
                    ? onAutoEnvironment?.()
                    : onEnvironmentChange?.(value as EnvironmentId)
                }
              >
                {onAutoEnvironment && (
                  <MenuRadioItem
                    value="auto"
                    disabled={envLocked}
                    closeOnClick
                    onClick={() => {
                      if (autoEnvironmentLabel) onAutoEnvironment?.();
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <ScaleIcon className="size-3" aria-hidden="true" />
                      <span className="min-w-0 truncate">
                        {autoEnvironmentLabel ?? gt`Auto balance`}
                      </span>
                    </span>
                  </MenuRadioItem>
                )}
                {orderedEnvironments.map((env, index) => {
                  const showPinnedBreak = isPinnedSectionBoundary(
                    orderedEnvironments,
                    index,
                    (candidate) => candidate.pinned === true,
                  );
                  return (
                    <Fragment key={env.environmentId}>
                      {showPinnedBreak ? <MenuSeparator /> : null}
                      <MenuRadioItem
                        data-pin-item-id={env.environmentId}
                        disabled={
                          envLocked || (!onEnvironmentChange && env.environmentId !== environmentId)
                        }
                        value={env.environmentId}
                        closeOnClick
                      >
                        <span className="flex w-full min-w-0 items-center gap-1.5">
                          <EnvironmentMachineIcon kind={env.machine} className="size-3 shrink-0" />
                          <span className="min-w-0 flex-1 truncate">{env.label}</span>
                          <ProjectPinButton
                            name={env.label}
                            pinned={env.pinned === true}
                            shortcutLabel={pinShortcutLabel}
                            onToggle={() => setEnvironmentPinned(env.environmentId, !env.pinned)}
                          />
                        </span>
                      </MenuRadioItem>
                    </Fragment>
                  );
                })}
              </MenuRadioGroup>
              {addTargets.length > 0 ? (
                <MenuSub>
                  <MenuSubTrigger>
                    <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                      <PlusIcon className="size-3" />
                      <span className="min-w-0 truncate">
                        <T>Add to another machine</T>
                      </span>
                    </span>
                  </MenuSubTrigger>
                  <MenuSubPopup {...(!isPanel ? composerFloatingLayerProps : {})}>
                    {addTargets.map((target) => (
                      <MenuItem
                        key={target.environmentId}
                        onClick={() => onAddToMachine(target.environmentId)}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <EnvironmentMachineIcon kind={target.machine} className="size-3" />
                          <span className="min-w-0 truncate">{target.label}</span>
                        </span>
                      </MenuItem>
                    ))}
                  </MenuSubPopup>
                </MenuSub>
              ) : null}
            </MenuGroup>
            {showWorkspaceGroup ? <MenuSeparator /> : null}
          </>
        ) : null}
        {showWorkspaceGroup ? (
          <MenuGroup>
            <MenuGroupLabel>
              <T>Workspace</T>
            </MenuGroupLabel>
            <MenuRadioGroup
              value={effectiveEnvMode}
              onValueChange={(value) => {
                if (value === "previous-worktree") {
                  onUsePreviousWorktree();
                  return;
                }
                onEnvModeChange(value as EnvMode);
              }}
            >
              <MenuRadioItem
                disabled={envModeLocked || forceNewWorktree}
                value="local"
                closeOnClick
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {activeWorktreePath ? (
                    <FolderGitIcon className="size-3" />
                  ) : (
                    <FolderIcon className="size-3" />
                  )}
                  <MiddleTruncate value={resolveCurrentWorkspaceLabel(activeWorktreePath, m)} />
                </span>
              </MenuRadioItem>
              <MenuRadioItem disabled={envModeLocked} value="worktree" closeOnClick>
                <span className="flex min-w-0 items-center gap-1.5">
                  <FolderGit2Icon className="size-3" />
                  <span className="min-w-0 truncate">{resolveEnvModeLabel("worktree", m)}</span>
                </span>
              </MenuRadioItem>
              {previousWorktreeLabel ? (
                <MenuRadioItem disabled={envModeLocked} value="previous-worktree" closeOnClick>
                  <PreviousWorktreeItemContent branch={previousWorktreeBranch} />
                </MenuRadioItem>
              ) : null}
            </MenuRadioGroup>
          </MenuGroup>
        ) : null}
        {environmentActions ? (
          <>
            {showPathGroup || runOnEnvironments || showWorkspaceGroup ? <MenuSeparator /> : null}
            {environmentActions}
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});

const COMPOSER_CONTEXT_MOTION_DURATION_MS = 180;
const COMPOSER_CONTEXT_MOTION_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
const COMPOSER_CONTEXT_LABEL_SELECTOR = "[data-composer-label]";
const RESTING_CONTROLS_SELECTOR = '[data-chat-composer-resting-controls="true"]';

function flexGap(element: HTMLElement | null): number {
  while (element && getComputedStyle(element).display === "contents") {
    element = element.parentElement;
  }
  return element ? Number.parseFloat(getComputedStyle(element).columnGap) || 0 : 0;
}

/** A hidden or squeezed label's scrollWidth loses its tail, causing label/icon flapping. */
function labelTextWidth(label: HTMLElement, range: Range): number {
  const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
  let width = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node);
    width += range.getBoundingClientRect().width;
  }
  const motion = label.querySelector<HTMLElement>("[data-composer-label-motion]");
  const maxWidth = motion ? Number.parseFloat(getComputedStyle(motion).maxWidth) : Number.NaN;
  return Number.isFinite(maxWidth) ? Math.min(width, maxWidth) : width;
}

function animateLabelWidths(
  previousRects: ReadonlyMap<HTMLElement, DOMRect>,
  animations: Map<HTMLElement, Animation>,
) {
  for (const animation of animations.values()) animation.cancel();
  animations.clear();
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  for (const [label, previousRect] of previousRects) {
    if (!label.isConnected) continue;
    const nextWidth = label.getBoundingClientRect().width;
    if (Math.abs(previousRect.width - nextWidth) < 0.5) continue;

    const animation = label.animate(
      [
        { width: `${previousRect.width}px`, maxWidth: `${previousRect.width}px` },
        { width: `${nextWidth}px`, maxWidth: `${nextWidth}px` },
      ],
      {
        duration: COMPOSER_CONTEXT_MOTION_DURATION_MS,
        easing: COMPOSER_CONTEXT_MOTION_EASING,
        fill: "backwards",
      },
    );
    animations.set(label, animation);
    animation.addEventListener(
      "finish",
      () => {
        if (animations.get(label) === animation) animations.delete(label);
      },
      { once: true },
    );
  }
}

/**
 * How far the strip collapses: labels to icons, then the branch. The strip is measured when
 * it, a control group or a hosted control resizes, when its text or children
 * change, and when fonts load, which covers everything the widths depend on.
 */
function useStripCompaction(): readonly [
  attach: (element: HTMLDivElement | null) => (() => void) | undefined,
  compaction: ContextStripCompaction,
] {
  const [compaction, setCompaction] = useState<ContextStripCompaction>("none");

  const attach = (current: HTMLDivElement | null) => {
    if (!current) return;
    let measured = false;
    const labelAnimations = new Map<HTMLElement, Animation>();

    const measure = () => {
      // Hidden tabs retain stage layout but must keep their last label mode.
      if (!current.checkVisibility()) return;
      // The committed attribute, not render state, so a stale closure cannot misread it.
      const compact = readContextStripCompaction(current.dataset.compact);
      const stripWidth = current.clientWidth;
      if (stripWidth === 0) return;
      const stripStyle = getComputedStyle(current);
      const available =
        stripWidth -
        (Number.parseFloat(stripStyle.paddingInlineStart) || 0) -
        (Number.parseFloat(stripStyle.paddingInlineEnd) || 0);
      const stripGap = Number.parseFloat(stripStyle.columnGap) || 0;
      let needed = 0;
      let labelsNeeded = 0;
      let groups = 0;
      for (const child of current.children) {
        if (!(child instanceof HTMLElement)) continue;
        const controls = child.querySelector<HTMLElement>(RESTING_CONTROLS_SELECTOR);
        const controlsMeasurement = controls ? measureRestingComposerControls(controls) : null;
        if (controlsMeasurement) {
          child.style.minWidth = `${resolveRestingComposerControlsMinimumWidth(controlsMeasurement)}px`;
          groups += 1;
          needed += resolveRestingComposerControlsNarrowestWidth(controlsMeasurement, "none");
          labelsNeeded += resolveRestingComposerControlsNarrowestWidth(
            controlsMeasurement,
            "labels",
          );
          continue;
        }
        const width = contextStripGroupWidth(child);
        if (width <= 1) continue;
        groups += 1;
        needed += width;
        labelsNeeded += width;
      }
      needed += stripGap * Math.max(0, groups - 1);
      labelsNeeded += stripGap * Math.max(0, groups - 1);
      const range = document.createRange();
      for (const label of current.querySelectorAll<HTMLElement>(COMPOSER_CONTEXT_LABEL_SELECTOR)) {
        const textWidth = labelTextWidth(label, range);
        const renderedWidth =
          label.getBoundingClientRect().width +
          (Number.parseFloat(getComputedStyle(label).marginInlineStart) || 0);
        const missingWidth = Math.max(0, textWidth - renderedWidth);
        needed += missingWidth;
        labelsNeeded +=
          label.dataset.composerLabel === "hide"
            ? -renderedWidth - flexGap(label.parentElement)
            : missingWidth;
      }
      const nextCompaction = resolveContextStripCompaction({
        current: compact,
        neededWidth: needed,
        labelsNeededWidth: labelsNeeded,
        availableWidth: available,
      });
      const firstMeasure = !measured;
      measured = true;
      if (nextCompaction === compact) return;
      const previousRects = new Map(
        Array.from(current.querySelectorAll<HTMLElement>(COMPOSER_CONTEXT_LABEL_SELECTOR)).map(
          (label) => [label, label.getBoundingClientRect()] as const,
        ),
      );
      flushSync(() => setCompaction(nextCompaction));
      if (!firstMeasure) animateLabelWidths(previousRects, labelAnimations);
    };

    let stopResize = () => {};
    const observeSizes = () => {
      stopResize();
      stopResize = observeResize(
        [
          current,
          ...Array.from(current.children),
          ...Array.from(current.querySelectorAll(COMPOSER_CONTEXT_LABEL_SELECTOR)),
        ],
        measure,
      );
    };
    observeSizes();
    // Text and control changes alter natural widths without resizing a hidden
    // or squeezed label, so they re-measure too. Only added or removed elements
    // can change the observed set; re-subscribing delivers a measure itself.
    const mutations = new MutationObserver((records) => {
      const elementsChanged = records.some((record) =>
        [...record.addedNodes, ...record.removedNodes].some((node) => node instanceof Element),
      );
      if (elementsChanged) observeSizes();
      else measure();
    });
    mutations.observe(current, { childList: true, characterData: true, subtree: true });
    document.fonts.addEventListener("loadingdone", measure);
    return () => {
      stopResize();
      mutations.disconnect();
      document.fonts.removeEventListener("loadingdone", measure);
      for (const animation of labelAnimations.values()) animation.cancel();
    };
  };

  return [attach, compaction] as const;
}

export const BranchToolbar = memo(function BranchToolbar({
  layout = "composer",
  onOpenWorkspaceDetails,
  panelSection = "all",
  forceNewWorktree = false,
  ref,
  environmentId,
  threadId,
  projectId,
  worktreePath,
  isServerThread,
  showGitControls,
  showBranchControls = showGitControls,
  draftId,
  onEnvModeChange,
  envMode,
  activeThreadBranchOverride,
  onActiveThreadBranchOverrideChange,
  startFromOrigin,
  onStartFromOriginChange,
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  onCheckoutPullRequestRequest,
  onComposerFocusRequest,
  availableEnvironments,
  onEnvironmentChange,
  trailing,
  afterBranch,
  environmentUnavailable = false,
  panelPrRowsContainer,
  panelEnvironmentActions,
}: BranchToolbarProps) {
  const m = useMessages();
  const branchSelectorRef = useRef<BranchToolbarBranchSelectorHandle>(null);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  // The composer retains resolved thread details while bootstrap cleanup can remove its shell.
  const activeProjectRef = scopeProjectRef(environmentId, projectId);
  const activeProject = useProject(activeProjectRef);
  const scratchWorkspaceRoot = useServerConfigs().get(environmentId)?.scratchWorkspaceRoot;
  const activeWorktreePath = forceNewWorktree ? null : worktreePath;
  const effectiveEnvMode = forceNewWorktree ? "worktree" : envMode;
  const envModeLocked = envLocked || (isServerThread && activeWorktreePath !== null);

  const canUsePreviousWorktree = !isServerThread && !envModeLocked && !forceNewWorktree;
  const projectRefsForWorktreeLookup = canUsePreviousWorktree ? [activeProjectRef] : [];
  const projectThreads = useThreadShellsForProjectRefs(projectRefsForWorktreeLookup);
  const previousWorktreeSeed = canUsePreviousWorktree
    ? resolvePreviousWorktreeSeed({
        threads: projectThreads,
        currentWorktreePath: activeWorktreePath,
      })
    : null;

  const onUsePreviousWorktree = () => {
    if (!previousWorktreeSeed) return;
    setDraftThreadContext(draftId ?? threadRef, {
      branch: previousWorktreeSeed.branch,
      worktreePath: previousWorktreeSeed.worktreePath,
      envMode: "worktree",
      projectRef: activeProjectRef,
    });
  };

  useImperativeHandle(
    ref,
    () => ({
      focusBranchPicker: () => branchSelectorRef.current?.focus(),
      openBranchPicker: () => {
        if (onOpenWorkspaceDetails) onOpenWorkspaceDetails();
        else branchSelectorRef.current?.open();
      },
      usePreviousWorktree: () => {
        if (!showGitControls || !canUsePreviousWorktree || !previousWorktreeSeed) return;
        onUsePreviousWorktree();
        onComposerFocusRequest?.();
      },
    }),
    [
      canUsePreviousWorktree,
      onOpenWorkspaceDetails,
      onComposerFocusRequest,
      onUsePreviousWorktree,
      previousWorktreeSeed,
      showGitControls,
    ],
  );

  const addTargets = useAddProjectTargets(activeProject, availableEnvironments);
  const onAddToMachine = (targetEnvironmentId: EnvironmentId | null) =>
    openAddProjectToMachine({ projectRef: activeProjectRef, targetEnvironmentId });
  // A project on one machine still gets the picker when it can be added to another.
  const hasMultipleEnvironments = (availableEnvironments?.length ?? 0) > 1 || addTargets.length > 0;
  const showEnvironmentPicker = hasMultipleEnvironments && onEnvironmentChange !== undefined;
  const activeEnvironmentOption =
    availableEnvironments?.find((env) => env.environmentId === environmentId) ?? null;
  const [attachStrip, stripCompaction] = useStripCompaction();

  if (!activeProject) return null;

  const startsNewWorktree =
    showGitControls && effectiveEnvMode === "worktree" && activeWorktreePath === null;
  const offersRepositoryChoice =
    startsNewWorktree &&
    !isServerThread &&
    !envModeLocked &&
    (activeProject.trackedFolders?.length ?? 0) > 0;

  if (layout === "panel") {
    return (
      <div className="flex w-full flex-col" data-thread-panel-run-context>
        {panelSection !== "branch"
          ? // Without Git there is no worktree to make, so only the machine row is left.
            (showGitControls ? (["machine", "workspace"] as const) : (["machine"] as const)).map(
              (section) => (
                <RunContextSelector
                  key={section}
                  section={section}
                  displayMode="panel"
                  panelEnvironmentActions={panelEnvironmentActions}
                  workspaceRoot={activeProject.workspaceRoot}
                  forceNewWorktree={forceNewWorktree}
                  offersWorkspaceModes={showGitControls}
                  autoEnvironmentLabel={autoEnvironmentLabel}
                  onAutoEnvironment={onAutoEnvironment}
                  envLocked={envLocked}
                  envModeLocked={envModeLocked || !showGitControls}
                  environmentId={environmentId}
                  availableEnvironments={availableEnvironments}
                  showEnvironmentPicker={showEnvironmentPicker}
                  showEnvironmentIndicator={activeEnvironmentOption !== null}
                  onEnvironmentChange={onEnvironmentChange}
                  effectiveEnvMode={showGitControls ? effectiveEnvMode : "local"}
                  activeWorktreePath={activeWorktreePath}
                  onEnvModeChange={onEnvModeChange}
                  noProject={isScratchProject(activeProject, scratchWorkspaceRoot)}
                  previousWorktreeLabel={
                    previousWorktreeSeed
                      ? resolvePreviousWorktreeLabel(previousWorktreeSeed, m)
                      : null
                  }
                  previousWorktreeBranch={previousWorktreeSeed?.branch ?? null}
                  onUsePreviousWorktree={onUsePreviousWorktree}
                  addTargets={addTargets}
                  onAddToMachine={onAddToMachine}
                />
              ),
            )
          : null}
        {panelSection !== "workspace" ? (
          <BranchToolbarBranchSelector
            displayMode="panel"
            ref={branchSelectorRef}
            forceNewWorktree={forceNewWorktree}
            className="w-full"
            environmentId={environmentId}
            threadId={threadId}
            {...(draftId ? { draftId } : {})}
            envLocked={envLocked}
            effectiveEnvModeOverride={effectiveEnvMode}
            {...(activeThreadBranchOverride !== undefined ? { activeThreadBranchOverride } : {})}
            {...(onActiveThreadBranchOverrideChange ? { onActiveThreadBranchOverrideChange } : {})}
            startFromOrigin={startFromOrigin}
            onStartFromOriginChange={onStartFromOriginChange}
            {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
            {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
            {...(panelPrRowsContainer !== undefined
              ? { prRowsContainer: panelPrRowsContainer }
              : {})}
          />
        ) : null}
      </div>
    );
  }

  // As on main: shown when there is another machine to pick or add, or the thread runs remotely.
  const showMachineChip =
    activeEnvironmentOption?.isPrimary !== true ||
    environmentUnavailable ||
    hasMultipleEnvironments;
  const workspaceMenuProps = {
    forceNewWorktree,
    envModeLocked,
    environmentId,
    effectiveEnvMode,
    activeWorktreePath,
    onEnvModeChange,
    workspaceRoot: activeProject.workspaceRoot,
    previousWorktree: previousWorktreeSeed,
    onUsePreviousWorktree,
  };
  const machineMenu = showMachineChip ? (
    <MachineMenu
      autoEnvironmentLabel={autoEnvironmentLabel}
      onAutoEnvironment={onAutoEnvironment}
      envLocked={envLocked}
      environmentId={environmentId}
      availableEnvironments={availableEnvironments}
      showEnvironmentPicker={showEnvironmentPicker}
      onEnvironmentChange={onEnvironmentChange}
      environmentUnavailable={environmentUnavailable}
      addTargets={addTargets}
      onAddToMachine={onAddToMachine}
    />
  ) : null;
  return (
    <ComposerSurface.ContextStrip
      ref={attachStrip}
      data-compact={stripCompaction === "none" ? undefined : stripCompaction}
      data-composer-context-control
    >
      {machineMenu}
      {showGitControls && !showBranchControls && !onOpenWorkspaceDetails ? (
        <WorkspaceMenu {...workspaceMenuProps} />
      ) : null}
      {offersRepositoryChoice ? (
        <WorktreeRepositoriesControl
          project={activeProject}
          draftTarget={draftId ?? threadRef}
          offersBaseBranch={!showBranchControls}
        />
      ) : null}
      {!showGitControls || !showBranchControls || onOpenWorkspaceDetails ? null : (
        <BranchToolbarBranchSelector
          forceNewWorktree={forceNewWorktree}
          ref={branchSelectorRef}
          className="min-w-0 flex-initial"
          renderWorkspaceMenu={(branch) => (
            <WorkspaceMenu {...workspaceMenuProps} branch={branch} />
          )}
          environmentId={environmentId}
          threadId={threadId}
          {...(draftId ? { draftId } : {})}
          envLocked={envLocked}
          effectiveEnvModeOverride={effectiveEnvMode}
          {...(activeThreadBranchOverride !== undefined ? { activeThreadBranchOverride } : {})}
          {...(onActiveThreadBranchOverrideChange ? { onActiveThreadBranchOverrideChange } : {})}
          startFromOrigin={startFromOrigin}
          onStartFromOriginChange={onStartFromOriginChange}
          {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
          {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
        />
      )}
      {afterBranch}
      {trailing}
    </ComposerSurface.ContextStrip>
  );
});
