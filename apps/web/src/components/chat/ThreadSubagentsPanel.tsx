import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  sideThreadComposer,
  sideThreadKindOf,
  sideThreadOpenIntentOf,
} from "@t3tools/client-runtime/side-thread";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentDetailPreview,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  isTerminalSubagentStatus,
  workflowMemberModelSelection,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import { subagentRequest, threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2ThreadShell,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatHostedThreadLink } from "@t3tools/shared/threadLinks";
import { useNavigate, useRouter } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowRightLeftIcon,
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  CornerLeftUpIcon,
  GitBranchIcon,
  GitForkIcon,
  LinkIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  SquareIcon,
} from "lucide-react";
import { Fragment, useState, type MouseEvent as ReactMouseEvent } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useArchivedThreadSnapshots } from "~/lib/archivedThreadsState";
import { cn, isMacPlatform } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  hasInstanceBadge,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import {
  readThreadShell,
  useAnyEnvironmentHiding,
  useHiddenThreadKeys,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShell,
  useReopenedRemoteTasks,
  useServerConfigs,
  useThreadFamilyShells,
} from "~/state/entities";
import { useEnvironment, useEnvironmentProviders } from "~/state/environments";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { orchestrationEnvironment, threadTitlesRead } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment, threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { phaseElapsed } from "./ThreadLineageWorkflowRow";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { EnvironmentSubagentAvatar } from "./V2LifecycleRow";
import {
  buildThreadSubagentsPanelModel,
  resolvePanelSubagentStopTarget,
  type LocalSubagentPanelLine,
  type PanelSubagentStopTarget,
  type RelatedThreadPanelItem,
  type RemoteSubagentPanelLine,
  type SubagentPanelParentItem,
} from "./threadSubagentsPanel.logic";

const SUBAGENT_ROW_CLASS =
  "group/subagent-row relative flex w-full items-center gap-2.5 rounded-md py-1.5 pr-1.5 text-left transition-colors hover:bg-accent/60";

const HOVER_HIDE_TRAILING_CLASS =
  "transition-opacity group-hover/subagent-row:opacity-0 group-has-[[data-subagent-action]:focus-visible]/subagent-row:opacity-0 group-has-[[data-popup-open]]/subagent-row:opacity-0 pointer-coarse:opacity-0";

function formatCompactSubagentPreview(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/^Requested model [^;\n]+;\s*the provider reported running [^.\n]+\.\s*/i, "")
    .replace(/\[([^\]]+)\]\([^)\s]*(?:\)|$)/g, "$1")
    .replace(/[*`#]+/g, "")
    .trim();
  return subagentCardDetail(cleaned.length > 0 ? cleaned : raw);
}

function focusOpenedPanelThread(parentRef: ScopedThreadRef, childThreadId: ThreadId) {
  const kind = sideThreadKindOf(
    readThreadShell(scopeThreadRef(parentRef.environmentId, childThreadId))?.source ?? null,
  );
  requestWorkspaceFocus(
    kind !== null && sideThreadComposer(kind) === "composer"
      ? {
          area: "panel",
          selector: `[data-side-chat-pane="${CSS.escape(childThreadId)}"] [data-workspace-area="composer"] [contenteditable="true"]`,
        }
      : { area: "panel" },
  );
}

function subagentAttentionLabel(
  shell: OrchestrationV2ThreadShell | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  const kind = shell === null ? null : subagentRequest(shell);
  if (kind === "approval") return gt`Needs approval`;
  if (kind === "user_input") return gt`Needs input`;
  return null;
}

function LocalSubagentRow(props: {
  readonly line: LocalSubagentPanelLine;
  readonly threadRef: ScopedThreadRef;
  readonly parentThread: Pick<
    OrchestrationV2ThreadShell,
    "projectId" | "worktreePath" | "branch"
  > | null;
  readonly parentProject: ReturnType<typeof useProjects>[number] | undefined;
  readonly projects: ReadonlyArray<ReturnType<typeof useProjects>[number]>;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly resolvedTitles: Readonly<Record<string, string>>;
  readonly openSurfaceIds: ReadonlySet<string>;
  readonly workflowMemberDescendants: ReadonlyMap<ThreadId, ReadonlyArray<LocalSubagentPanelLine>>;
  readonly stoppingId: string | null;
  readonly canOperate: boolean;
  readonly canOperateWorkflow: boolean;
  readonly onOpenInPanel: (threadId: ThreadId) => void;
  readonly onOpenInMain: (threadId: ThreadId) => void;
  readonly onStopTarget: (stopKey: string, target: PanelSubagentStopTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { line, threadRef } = props;
  const { subagent, childShell, childThreadId, workflowGroup, depth, status, active } = line;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [workflowExpanded, setWorkflowExpanded] = useState(
    workflowGroup !== null && workflowGroup.workflow.status === "running",
  );
  const [phaseOpen, setPhaseOpen] = useState<ReadonlyMap<number, boolean>>(() => new Map());

  const menuAnchor = menuPosition
    ? { getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0) }
    : undefined;

  const rawTitle =
    workflowGroup?.workflow.workflowName ??
    (childThreadId !== null && Object.hasOwn(props.resolvedTitles, childThreadId)
      ? props.resolvedTitles[childThreadId]
      : undefined) ??
    childShell?.title ??
    subagent?.title ??
    childThreadId ??
    gt`Subagent`;
  const title = formatSubagentDisplayTitle(rawTitle);

  const childSelection =
    subagent?.origin === "app_owned" ? childShell?.modelSelection : subagent?.modelSelection;
  const providerInstanceId =
    childSelection?.instanceId ?? subagent?.providerInstanceId ?? childShell?.providerInstanceId;
  const provider = props.providers?.find((entry) => entry.instanceId === providerInstanceId);
  const driver = provider?.driver ?? subagent?.driver;
  const childProject = props.projects.find((project) => project.id === childShell?.projectId);
  const metadata = resolveSubagentMetadata(
    {
      model: subagent?.model ?? null,
      modelSelection: childSelection ?? childShell?.modelSelection,
      provider,
      parentThread: props.parentThread,
      childThread: childShell,
      parentProject: props.parentProject,
      childProject,
    },
    m,
  );
  const modelLabel = metadata.modelSlug !== null ? metadata.modelLabel : null;
  const branchLabel =
    childShell?.branch && childShell.branch !== props.parentThread?.branch
      ? childShell.branch
      : null;

  const failed = status === "failed";
  const attention = subagentAttentionLabel(childShell, gt);
  const preview = formatCompactSubagentPreview(
    (subagent
      ? subagentDetailPreview({
          status,
          result: subagent.result ?? subagent.error,
          progress: subagent.progress,
        })
      : null) ??
      (childShell?.latestVisibleMessage?.role === "assistant"
        ? childShell.latestVisibleMessage.text
        : null),
  );
  const { timing } = line;
  const hasElapsed = timing !== null && deriveSubagentElapsedMs(timing, 0) !== null;
  const stopTarget = resolvePanelSubagentStopTarget({
    subagent: subagent?.rawSubagent,
    childThreadId,
    childThread: childShell,
    active,
    canOperate: props.canOperate,
    canOperateWorkflow: props.canOperateWorkflow,
  });
  const stopKey =
    stopTarget?.kind === "workflow"
      ? stopTarget.input.subagentId
      : (childThreadId ?? subagent?.id ?? line.key);
  const showStop = stopTarget !== null;
  const isStopping = showStop && props.stoppingId === stopKey;
  const isOpenTab = childThreadId !== null && props.openSurfaceIds.has(`thread:${childThreadId}`);

  const handleRowClick = (event: ReactMouseEvent) => {
    if (childThreadId === null) return;
    if (sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)) === "alternate") {
      props.onOpenInMain(childThreadId);
      return;
    }
    props.onOpenInPanel(childThreadId);
  };

  const handleCopyLink = () => {
    if (childThreadId === null) return;
    const link = formatHostedThreadLink(
      scopeThreadRef(threadRef.environmentId, childThreadId),
      title,
      configuredHostedAppUrl(),
    );
    void writeTextToClipboard(link, {
      target: "link",
      unavailableMessage: msg("Clipboard API is unavailable while copying link."),
      failureMessage: msg("Failed to copy link to the clipboard."),
    });
  };

  const statusText = attention ?? threadRelationshipStatusLabel(status, m);
  const statusToneClass =
    attention !== null || active
      ? "text-info"
      : failed
        ? "text-destructive"
        : "text-muted-foreground";

  const avatar = providerInstanceId ? (
    <EnvironmentSubagentAvatar
      environmentId={threadRef.environmentId}
      providerInstanceId={providerInstanceId}
      driver={driver}
      status={status}
    />
  ) : (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted">
      <ThreadRelationshipIcon
        driver={driver}
        provider={provider}
        providerEntries={props.providerEntries}
        fallbackIcon={BotIcon}
        status={status}
      />
    </span>
  );

  const hasRowActions = childThreadId !== null || showStop;
  const clampedDepth = Math.min(depth, 3);
  const rowBody = (
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{title}</span>
        {isOpenTab ? (
          <span
            aria-label={gt`Open in tab`}
            className="size-1.5 shrink-0 rounded-full bg-primary/70"
          />
        ) : null}
        {line.childCount > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground">
            <GitForkIcon aria-hidden className="size-3" />
            <span className="tabular-nums">{line.childCount}</span>
          </span>
        ) : null}
        <span
          className={cn(
            "ml-auto flex shrink-0 items-center gap-1 text-2xs tabular-nums",
            statusToneClass,
            hasRowActions && HOVER_HIDE_TRAILING_CLASS,
          )}
        >
          {active || failed || attention !== null || !hasElapsed ? (
            <span className={attention !== null ? "font-medium" : undefined}>{statusText}</span>
          ) : null}
          {hasElapsed && timing !== null ? (
            <>
              {active || failed || attention !== null ? <span aria-hidden>·</span> : null}
              <span className="text-muted-foreground">
                <AgentElapsed agent={timing} compact />
              </span>
            </>
          ) : null}
        </span>
      </span>
      <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground">
        {modelLabel ? <span className="shrink-0">{modelLabel}</span> : null}
        {branchLabel ? (
          <span className="inline-flex min-w-0 max-w-28 shrink-0 items-center gap-0.5 font-mono">
            <GitBranchIcon aria-hidden className="size-2.5 shrink-0" />
            <MiddleTruncate value={branchLabel} showTitle={false} />
          </span>
        ) : null}
        {preview ? (
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              failed ? "text-destructive/90" : "text-muted-foreground/85",
            )}
          >
            {modelLabel || branchLabel ? `· ${preview}` : preview}
          </span>
        ) : null}
        {!active && line.updatedAt ? (
          <span
            className={cn(
              "ml-auto shrink-0 whitespace-nowrap tabular-nums",
              hasRowActions && HOVER_HIDE_TRAILING_CLASS,
            )}
          >
            <RelativeTime timestamp={line.updatedAt} />
          </span>
        ) : null}
      </span>
    </span>
  );

  const phases = workflowGroup?.phases.filter((phase) => phase.members.length > 0) ?? [];

  return (
    <li className="list-none">
      <div
        data-subagent-panel-row={childThreadId ?? line.key}
        className={SUBAGENT_ROW_CLASS}
        style={{ paddingLeft: `${0.5 + clampedDepth * 1.25}rem` }}
        onContextMenu={(event) => {
          if (childThreadId === null) return;
          event.preventDefault();
          event.stopPropagation();
          setMenuPosition({ x: event.clientX, y: event.clientY });
          setMenuOpen(true);
        }}
      >
        {clampedDepth > 0 ? (
          <span
            aria-hidden
            className="pointer-events-none absolute top-0 h-1/2 w-2 rounded-bl-sm border-b border-l border-border/70"
            style={{ left: `${1.25 + (clampedDepth - 1) * 1.25}rem` }}
          />
        ) : null}
        <Tooltip>
          <TooltipTrigger
            delay={300}
            render={
              childThreadId !== null ? (
                <button
                  type="button"
                  onClick={handleRowClick}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    props.onOpenInMain(childThreadId);
                  }}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                />
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left" />
              )
            }
          >
            {avatar}
            {rowBody}
          </TooltipTrigger>
          {subagent && providerInstanceId ? (
            <ThreadHoverCardPopup side="left">
              <SubagentTooltipContent
                title={title}
                model={subagent.model}
                providerInstanceId={providerInstanceId}
                origin={subagent.origin}
                modelSelection={childSelection}
                provider={provider}
                providers={props.providers}
                driver={driver}
                elapsed={timing ? <AgentElapsed agent={timing} /> : null}
                status={status}
                result={subagent.result}
                progress={subagent.progress}
                parentThread={props.parentThread ?? undefined}
                childThread={childShell ?? undefined}
                parentProject={props.parentProject}
                childProject={childProject}
              />
            </ThreadHoverCardPopup>
          ) : (
            <TooltipPopup side="left">
              <span className="block font-medium">{title}</span>
              <span className="block text-muted-foreground">{statusText}</span>
            </TooltipPopup>
          )}
        </Tooltip>

        {workflowGroup !== null ? (
          <Button
            variant="ghost"
            size="icon-micro"
            aria-expanded={workflowExpanded}
            aria-label={workflowExpanded ? gt`Collapse ${{ title }}` : gt`Expand ${{ title }}`}
            onClick={(event) => {
              event.stopPropagation();
              setWorkflowExpanded((value) => !value);
            }}
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", workflowExpanded && "rotate-180")}
            />
          </Button>
        ) : null}

        {childThreadId !== null || showStop ? (
          <span
            className={cn(
              "absolute top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-r-md bg-background py-0.5 pr-0.5 pl-4",
              workflowGroup !== null ? "right-9" : "right-1",
              "[mask-image:linear-gradient(to_right,transparent,black_1rem)]",
              "pointer-events-none opacity-0 group-hover/subagent-row:pointer-events-auto group-hover/subagent-row:opacity-100",
              "has-[[data-popup-open]]:pointer-events-auto has-[[data-popup-open]]:opacity-100",
              "has-[[data-subagent-action]:focus-visible]:pointer-events-auto has-[[data-subagent-action]:focus-visible]:opacity-100",
              "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            )}
          >
            <span aria-hidden className="absolute inset-0 bg-accent/60" />
            {stopTarget !== null ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    data-subagent-action=""
                    variant="ghost"
                    size="icon-micro"
                    aria-label={
                      stopTarget.kind === "workflow"
                        ? gt`Stop workflow ${{ title }}`
                        : gt`Stop subagent ${{ title }}`
                    }
                    disabled={props.stoppingId !== null}
                    onClick={(event) => {
                      event.stopPropagation();
                      props.onStopTarget(stopKey, stopTarget);
                    }}
                    className="relative"
                  >
                    {isStopping ? (
                      <Spinner size="xs" />
                    ) : (
                      <SquareIcon aria-hidden className="size-3 fill-current text-destructive" />
                    )}
                  </Button>
                }
                label={
                  stopTarget.kind === "workflow" ? gt`Stop entire workflow` : gt`Stop subagent`
                }
              />
            ) : null}
            {childThreadId !== null ? (
              <Menu
                open={menuOpen}
                onOpenChange={(open) => {
                  setMenuOpen(open);
                  if (!open) setMenuPosition(null);
                }}
              >
                <MenuTrigger
                  render={
                    <Button
                      data-subagent-action=""
                      variant="ghost"
                      size="icon-micro"
                      aria-label={gt`Actions for ${{ title }}`}
                      className="relative"
                    >
                      <MoreHorizontalIcon className="size-3.5" />
                    </Button>
                  }
                />
                <MenuPopup
                  anchor={menuAnchor}
                  align={menuPosition ? "start" : "end"}
                  side="bottom"
                  sideOffset={menuPosition ? 0 : 4}
                >
                  <MenuItem onClick={() => props.onOpenInPanel(childThreadId)}>
                    <PanelRightIcon className="size-3.5" />
                    <T>Open in side panel</T>
                  </MenuItem>
                  <MenuItem onClick={() => props.onOpenInMain(childThreadId)}>
                    <ArrowUpRightIcon className="size-3.5" />
                    <T>Open in main view</T>
                  </MenuItem>
                  {stopTarget !== null ? (
                    <MenuItem
                      disabled={props.stoppingId !== null}
                      onClick={() => props.onStopTarget(stopKey, stopTarget)}
                    >
                      <SquareIcon className="size-3.5" />
                      {stopTarget.kind === "workflow" ? (
                        <T>Stop entire workflow</T>
                      ) : (
                        <T>Stop subagent</T>
                      )}
                    </MenuItem>
                  ) : null}
                  <MenuItem onClick={handleCopyLink}>
                    <LinkIcon className="size-3.5" />
                    <T>Copy link</T>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : null}
          </span>
        ) : null}
      </div>

      {workflowGroup !== null && workflowExpanded && providerInstanceId ? (
        <div className="flex flex-col">
          {phases.map((phase) => {
            const isOpen = phaseOpen.get(phase.index) ?? phase.state === "running";
            return (
              <div key={phase.index} className="flex flex-col">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() =>
                    setPhaseOpen((current) => new Map(current).set(phase.index, !isOpen))
                  }
                  style={{ paddingLeft: `${0.5 + Math.min(depth + 1, 3) * 1.25}rem` }}
                  className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-2xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                >
                  <span aria-hidden className="-ml-2 h-5 w-px shrink-0 bg-border/70" />
                  <ChevronDownIcon
                    aria-hidden
                    className={cn("size-3 shrink-0 transition-transform", !isOpen && "-rotate-90")}
                  />
                  <span className="min-w-0 flex-1 truncate">{phase.title}</span>
                  <span className="shrink-0 tabular-nums">
                    {phase.settledCount}/{phase.members.length}
                  </span>
                  <span className="shrink-0 tabular-nums empty:hidden">
                    <AgentElapsed agent={phaseElapsed(phase)} compact />
                  </span>
                </button>
                {isOpen ? (
                  <ul className="m-0 list-none p-0">
                    {phase.members.map((member) => {
                      const memberThreadId = member.childThreadId as ThreadId | null;
                      const memberDescendants =
                        memberThreadId !== null
                          ? (props.workflowMemberDescendants.get(memberThreadId) ?? [])
                          : [];
                      return (
                        <Fragment key={member.id}>
                          <WorkflowMemberPanelRow
                            member={member}
                            depth={depth + 1}
                            environmentId={threadRef.environmentId}
                            providerInstanceId={providerInstanceId}
                            provider={provider}
                            providers={props.providers}
                            driver={driver}
                            openSurfaceIds={props.openSurfaceIds}
                            onOpenInPanel={props.onOpenInPanel}
                            onOpenInMain={props.onOpenInMain}
                          />
                          {memberDescendants.map((descendant) => (
                            <LocalSubagentRow
                              key={descendant.key}
                              line={descendant}
                              threadRef={threadRef}
                              parentThread={props.parentThread}
                              parentProject={props.parentProject}
                              projects={props.projects}
                              providers={props.providers}
                              providerEntries={props.providerEntries}
                              resolvedTitles={props.resolvedTitles}
                              openSurfaceIds={props.openSurfaceIds}
                              workflowMemberDescendants={props.workflowMemberDescendants}
                              stoppingId={props.stoppingId}
                              canOperate={props.canOperate}
                              canOperateWorkflow={props.canOperateWorkflow}
                              onOpenInPanel={props.onOpenInPanel}
                              onOpenInMain={props.onOpenInMain}
                              onStopTarget={props.onStopTarget}
                            />
                          ))}
                        </Fragment>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            );
          })}
          {workflowGroup.unphasedMembers.length > 0 ? (
            <ul className="m-0 list-none p-0">
              {workflowGroup.unphasedMembers.map((member) => {
                const memberThreadId = member.childThreadId as ThreadId | null;
                const memberDescendants =
                  memberThreadId !== null
                    ? (props.workflowMemberDescendants.get(memberThreadId) ?? [])
                    : [];
                return (
                  <Fragment key={member.id}>
                    <WorkflowMemberPanelRow
                      member={member}
                      depth={depth + 1}
                      environmentId={threadRef.environmentId}
                      providerInstanceId={providerInstanceId}
                      provider={provider}
                      providers={props.providers}
                      driver={driver}
                      openSurfaceIds={props.openSurfaceIds}
                      onOpenInPanel={props.onOpenInPanel}
                      onOpenInMain={props.onOpenInMain}
                    />
                    {memberDescendants.map((descendant) => (
                      <LocalSubagentRow
                        key={descendant.key}
                        line={descendant}
                        threadRef={threadRef}
                        parentThread={props.parentThread}
                        parentProject={props.parentProject}
                        projects={props.projects}
                        providers={props.providers}
                        providerEntries={props.providerEntries}
                        resolvedTitles={props.resolvedTitles}
                        openSurfaceIds={props.openSurfaceIds}
                        workflowMemberDescendants={props.workflowMemberDescendants}
                        stoppingId={props.stoppingId}
                        canOperate={props.canOperate}
                        canOperateWorkflow={props.canOperateWorkflow}
                        onOpenInPanel={props.onOpenInPanel}
                        onOpenInMain={props.onOpenInMain}
                        onStopTarget={props.onStopTarget}
                      />
                    ))}
                  </Fragment>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function WorkflowMemberPanelRow(props: {
  readonly member: RuntimeSubagent;
  readonly depth: number;
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly driver: ProviderDriverKind | undefined;
  readonly openSurfaceIds: ReadonlySet<string>;
  readonly onOpenInPanel: (threadId: ThreadId) => void;
  readonly onOpenInMain: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { member } = props;
  const threadId = member.childThreadId as ThreadId | null;
  const failed = member.status === "failed";
  const detail = subagentCardDetail(
    isTerminalSubagentStatus(member.status)
      ? (member.error ?? member.result ?? member.progress)
      : member.progress,
  );
  const isOpenTab = threadId !== null && props.openSurfaceIds.has(`thread:${threadId}`);
  return (
    <li className="list-none">
      <div
        className={SUBAGENT_ROW_CLASS}
        style={{ paddingLeft: `${0.5 + Math.min(props.depth, 3) * 1.25}rem` }}
      >
        <span aria-hidden className="-ml-2 h-7 w-px shrink-0 bg-border/70" />
        <Tooltip>
          <TooltipTrigger
            delay={300}
            render={
              threadId !== null ? (
                <button
                  type="button"
                  onClick={(event) => {
                    if (
                      sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)) ===
                      "alternate"
                    ) {
                      props.onOpenInMain(threadId);
                    } else {
                      props.onOpenInPanel(threadId);
                    }
                  }}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    props.onOpenInMain(threadId);
                  }}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                />
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left" />
              )
            }
          >
            <EnvironmentSubagentAvatar
              environmentId={props.environmentId}
              providerInstanceId={props.providerInstanceId}
              driver={props.driver}
              status={member.status}
            />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">
                  {member.title}
                </span>
                {isOpenTab ? (
                  <span
                    aria-label={gt`Open in tab`}
                    className="size-1.5 shrink-0 rounded-full bg-primary/70"
                  />
                ) : null}
                <span
                  className={cn(
                    "ml-auto shrink-0 text-2xs tabular-nums",
                    failed ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {member.startedAt ? (
                    <AgentElapsed agent={member} compact />
                  ) : (
                    threadRelationshipStatusLabel(member.status, m)
                  )}
                </span>
              </span>
              {detail ? (
                <span
                  className={cn(
                    "block truncate text-2xs",
                    failed ? "text-destructive/90" : "text-muted-foreground/85",
                  )}
                >
                  {detail}
                </span>
              ) : null}
            </span>
          </TooltipTrigger>
          <ThreadHoverCardPopup side="left">
            <SubagentTooltipContent
              title={member.title}
              model={member.model}
              providerInstanceId={props.providerInstanceId}
              origin="provider_native"
              modelSelection={workflowMemberModelSelection(member, props.providerInstanceId)}
              provider={props.provider}
              providers={props.providers}
              driver={props.driver}
              elapsed={<AgentElapsed agent={member} />}
              status={member.status}
              result={member.result ?? member.error}
              progress={member.progress}
            />
          </ThreadHoverCardPopup>
        </Tooltip>
      </div>
    </li>
  );
}

function RemoteSubagentPanelRow(props: {
  readonly line: RemoteSubagentPanelLine;
  readonly threadRef: ScopedThreadRef;
  readonly provider: ServerProvider | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { agent, status, active } = props.line;
  const { remoteChild } = agent;
  const childRef = scopeThreadRef(remoteChild.environmentId, remoteChild.threadId);
  const childShell = useQuietThreadShell(childRef);
  const connected = useEnvironment(remoteChild.environmentId)?.connection.phase === "connected";
  const titles = useEnvironmentQuery(
    connected && childShell === null
      ? orchestrationEnvironment.threadTitles({
          environmentId: childRef.environmentId,
          input: { threadIds: [childRef.threadId] },
        })
      : null,
  );
  const title = formatSubagentDisplayTitle(
    childShell?.title ?? titles.data?.[childRef.threadId] ?? agent.title ?? gt`Subagent`,
  );
  const opener = useLinkedThreadOpener(props.threadRef, remoteChild, title);
  const failed = status === "failed";
  const timing = {
    status,
    startedAt: agent.startedAt ? DateTime.formatIso(agent.startedAt) : null,
    completedAt: agent.completedAt ? DateTime.formatIso(agent.completedAt) : null,
  };
  const hasElapsed = deriveSubagentElapsedMs(timing, 0) !== null;
  const preview = formatCompactSubagentPreview(
    subagentDetailPreview({
      status,
      result: agent.result,
      progress: agent.progress,
    }),
  );

  return (
    <li className="list-none">
      <div className={SUBAGENT_ROW_CLASS} style={{ paddingLeft: "0.5rem" }}>
        <Tooltip>
          <TooltipTrigger
            delay={300}
            render={
              opener ? (
                <button
                  type="button"
                  onClick={(event) =>
                    opener.open(
                      sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)) ===
                        "alternate"
                        ? "main"
                        : opener.mode === "linked"
                          ? "panel"
                          : "primary",
                    )
                  }
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button !== 1) return;
                    event.preventDefault();
                    opener.open("main");
                  }}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
                />
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left" />
              )
            }
          >
            <EnvironmentSubagentAvatar
              environmentId={props.threadRef.environmentId}
              providerInstanceId={agent.providerInstanceId}
              driver={props.provider?.driver}
              remote={remoteChild}
              status={status}
            />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">
                  {title}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  <T>
                    on <Var>{remoteChild.label}</Var>
                  </T>
                </span>
                <span
                  className={cn(
                    "ml-auto flex shrink-0 items-center gap-1 text-2xs tabular-nums",
                    active ? "text-info" : failed ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {active || failed || !hasElapsed ? (
                    <span>{threadRelationshipStatusLabel(status, m)}</span>
                  ) : null}
                  {hasElapsed ? (
                    <>
                      {active || failed ? <span aria-hidden>·</span> : null}
                      <span className="text-muted-foreground">
                        <AgentElapsed agent={timing} compact />
                      </span>
                    </>
                  ) : null}
                </span>
              </span>
              {preview || (!active && props.line.updatedAt) ? (
                <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground">
                  {preview ? (
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate",
                        failed ? "text-destructive/90" : "text-muted-foreground/85",
                      )}
                    >
                      {preview}
                    </span>
                  ) : null}
                  {!active && props.line.updatedAt ? (
                    <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">
                      <RelativeTime timestamp={props.line.updatedAt} />
                    </span>
                  ) : null}
                </span>
              ) : null}
            </span>
          </TooltipTrigger>
          <TooltipPopup side="left">
            <span className="block font-medium">{title}</span>
            <span className="block text-muted-foreground">
              {opener?.mode === "linked"
                ? gt`Read the thread on ${{ label: remoteChild.label }}`
                : gt`Open on ${{ label: remoteChild.label }}`}
            </span>
          </TooltipPopup>
        </Tooltip>
      </div>
    </li>
  );
}

function DelegatedFromPanelRow(props: {
  readonly delegatedFrom: OrchestrationV2DelegatedFrom;
  readonly fallbackLabel: string | undefined;
  readonly anyInstanceBadge: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { delegatedFrom } = props;
  const environment = useEnvironment(delegatedFrom.environmentId);
  const parentRef = scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  const parent = useQuietThreadShell(parentRef);
  const readParent = useAtomCommand(threadTitlesRead);
  const [opening, setOpening] = useState(false);
  const label = environment?.label ?? props.fallbackLabel;
  const title = parent?.title ?? delegatedFrom.title;

  const openParent = async () => {
    if (opening || environment === null) return;
    setOpening(true);
    const location = router.latestLocation;
    const result = await readParent({
      environmentId: delegatedFrom.environmentId,
      input: { threadIds: [delegatedFrom.threadId] },
    });
    setOpening(false);
    if (router.latestLocation !== location) return;
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not open the parent thread` });
      return;
    }
    if (result.value[delegatedFrom.threadId] === undefined) {
      toastManager.add({ type: "info", title: gt`The parent thread was deleted` });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(parentRef),
    });
  };

  return (
    <li className="list-none">
      <div className={SUBAGENT_ROW_CLASS} style={{ paddingLeft: "0.5rem" }}>
        <Tooltip>
          <TooltipTrigger
            delay={300}
            render={
              <button
                type="button"
                aria-disabled={environment === null || undefined}
                onClick={() => {
                  if (environment === null) return;
                  void openParent();
                }}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 aria-disabled:cursor-default aria-disabled:opacity-60"
              />
            }
          >
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted">
              <ThreadRelationshipIcon
                anyInstanceBadge={props.anyInstanceBadge}
                fallbackIcon={CornerLeftUpIcon}
                status={null}
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate text-sm font-medium text-foreground">
                  {title}
                </span>
                {label ? (
                  <span className="ml-auto shrink-0 text-2xs text-muted-foreground">
                    <T>
                      on <Var>{label}</Var>
                    </T>
                  </span>
                ) : null}
              </span>
              <span className="block truncate text-2xs text-muted-foreground">
                <T>Delegated from</T>
              </span>
            </span>
          </TooltipTrigger>
          <TooltipPopup side="left">
            <span className="block font-medium">{title}</span>
            <span className="block text-muted-foreground">
              {environment === null
                ? label
                  ? gt`Delegated from ${{ label }}. Connect to it to open the parent thread.`
                  : gt`Delegated from a linked environment. Connect to it to open the parent thread.`
                : gt`Open parent agent on ${{ label: environment.label }}`}
            </span>
          </TooltipPopup>
        </Tooltip>
      </div>
    </li>
  );
}

function RelatedThreadRow(props: {
  readonly item: RelatedThreadPanelItem | Extract<SubagentPanelParentItem, { kind: "parent" }>;
  readonly resolvedTitle: string | undefined;
  readonly anyInstanceBadge: boolean;
  readonly canMerge: boolean;
  readonly merging: boolean;
  readonly onMerge?: (() => void) | undefined;
  readonly onOpenInPanel?: ((threadId: ThreadId) => void) | undefined;
  readonly onOpenInMain: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const isParent = "kind" in item && item.kind === "parent";
  const isSideChat = !isParent && "isSideChat" in item && item.isSideChat;
  const title = props.resolvedTitle ?? item.shell?.title ?? item.threadId;
  const Icon = isParent
    ? CornerLeftUpIcon
    : isSideChat
      ? MessagesSquareIcon
      : item.edge.kind === "transfer"
        ? ArrowRightLeftIcon
        : GitForkIcon;
  const relationLabel = isParent
    ? item.edge.kind === "subagent"
      ? gt`Parent agent`
      : gt`Forked from`
    : isSideChat
      ? gt`Side chat`
      : item.edge.kind === "transfer"
        ? gt`Context transfer`
        : gt`Fork`;
  const updatedAt = item.shell?.updatedAt ? DateTime.formatIso(item.shell.updatedAt) : null;

  return (
    <li className="list-none">
      <div className={SUBAGENT_ROW_CLASS} style={{ paddingLeft: "0.5rem" }}>
        <button
          type="button"
          onClick={(event) => {
            if (
              isSideChat &&
              props.onOpenInPanel &&
              sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)) !== "alternate"
            ) {
              props.onOpenInPanel(item.threadId);
            } else {
              props.onOpenInMain(item.threadId);
            }
          }}
          onMouseDown={(event) => {
            if (event.button === 1) event.preventDefault();
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            props.onOpenInMain(item.threadId);
          }}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted">
            <ThreadRelationshipIcon
              anyInstanceBadge={props.anyInstanceBadge}
              fallbackIcon={Icon}
              status={item.status}
            />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate text-sm font-medium text-foreground">{title}</span>
              <span className="ml-auto shrink-0 text-2xs text-muted-foreground">
                {threadRelationshipStatusLabel(item.status, m)}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
              <span className="truncate">{relationLabel}</span>
              {updatedAt ? (
                <span className="ml-auto shrink-0 tabular-nums">
                  <RelativeTime timestamp={updatedAt} />
                </span>
              ) : null}
            </span>
          </span>
        </button>
        {isParent && item.isMergeTarget && props.onMerge ? (
          <SharedTooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-micro"
                aria-label={gt`Merge back to ${{ title }}`}
                disabled={!props.canMerge || props.merging}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onMerge?.();
                }}
              >
                {props.merging ? (
                  <Spinner size="xs" />
                ) : (
                  <PullRequestGlyph.merged className="size-3.5" />
                )}
              </Button>
            }
            label={
              props.canMerge
                ? gt`Merge this conversation back into ${{ title }}`
                : gt`Complete a run in this fork before merging it back`
            }
          />
        ) : null}
      </div>
    </li>
  );
}

export function ThreadSubagentsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const configs = useServerConfigs();
  if (configs.get(threadRef.environmentId) === undefined) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <BotIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>Subagents unavailable</T>
        </p>
        <p className="max-w-60 text-xs text-muted-foreground">
          <T>The thread's environment is not available.</T>
        </p>
      </div>
    );
  }
  return <EnabledThreadSubagentsPanel threadRef={threadRef} />;
}

function EnabledThreadSubagentsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const { environmentId, threadId } = threadRef;

  // Mount the thread family through the shared registry so shell removals and snapshotSequence filter stale rows.
  useOpenThreadFamily(threadRef, true);
  const familyReadState = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(environmentId, threadId)),
  );
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const familyLiveShells = useThreadFamilyShells(threadRef);
  const archived = useArchivedThreadSnapshots([environmentId]);
  const archivedShells = archived.snapshots.find((entry) => entry.environmentId === environmentId)
    ?.snapshot.threads;

  const providersByEnvironment = useEnvironmentProviders();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const allProjects = useProjects();
  const reopenedRemoteTasks = useReopenedRemoteTasks(threadRef);
  const openSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );

  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [merging, setMerging] = useState(false);

  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    ...familyLiveShells,
    ...(archivedShells ?? []),
  ];
  const currentThread =
    projection?.thread ?? shells.find((thread) => thread.id === threadId) ?? null;

  const model = buildThreadSubagentsPanelModel({
    currentThreadId: threadId,
    currentThread,
    shells,
    projection,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
    isThreadHidden: (targetId) => hiddenKeys.has(threadKey({ environmentId, threadId: targetId })),
    hidingAnywhere,
    resolve: m,
  });

  const unlistedThreadIds = [
    ...new Set([
      ...model.parentItems.flatMap((item) =>
        item.kind === "parent" && item.shell === null ? [item.threadId] : [],
      ),
      ...model.subagentLines.flatMap((line) =>
        line.kind === "subagent" &&
        line.childThreadId !== null &&
        line.childShell === null &&
        !line.subagent?.title
          ? [line.childThreadId]
          : [],
      ),
      ...[...model.workflowMemberDescendants.values()].flatMap((descendants) =>
        descendants.flatMap((line) =>
          line.childThreadId !== null && line.childShell === null && !line.subagent?.title
            ? [line.childThreadId]
            : [],
        ),
      ),
      ...model.sideChats.flatMap((item) => (item.shell === null ? [item.threadId] : [])),
      ...model.relatedThreads.flatMap((item) => (item.shell === null ? [item.threadId] : [])),
    ]),
  ].sort();
  const unlistedThreadIdSet = new Set(unlistedThreadIds);
  const titlesQuery = useEnvironmentQuery(
    unlistedThreadIds.length === 0
      ? null
      : orchestrationEnvironment.threadTitles({
          environmentId,
          input: { threadIds: unlistedThreadIds },
        }),
  );
  const resolvedTitles = titlesQuery.data ?? {};
  // Omitted and archived threads remain reachable; only a settled lookup proves a non-subagent is gone.
  const isVisibleNonSubagent = (targetId: ThreadId) =>
    !unlistedThreadIdSet.has(targetId) ||
    !titlesQuery.isSuccess ||
    titlesQuery.isPending ||
    Object.hasOwn(resolvedTitles, targetId);
  const visibleParentItems = model.parentItems.filter(
    (item) => item.kind === "delegated-from" || isVisibleNonSubagent(item.threadId),
  );
  const visibleSideChats = model.sideChats.filter((item) => isVisibleNonSubagent(item.threadId));
  const visibleRelatedThreads = model.relatedThreads.filter((item) =>
    isVisibleNonSubagent(item.threadId),
  );

  const providers = providersByEnvironment.get(environmentId);
  const derivedProviderEntries = deriveProviderInstanceEntries(providers ?? []);
  const providerEntries = settings
    ? applyProviderInstanceSettings(
        derivedProviderEntries,
        settings,
        currentThread?.projectId ?? null,
      )
    : derivedProviderEntries;
  const anyInstanceBadge = hasInstanceBadge(providerEntries);
  const projects = allProjects.filter((project) => project.environmentId === environmentId);
  const currentProject = projects.find((project) => project.id === currentThread?.projectId);
  const openSurfaceIds = new Set(openSurfaces.map((surface) => surface.id));
  const latestMergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);

  const openInPanel = (targetThreadId: ThreadId) => {
    useRightPanelStore.getState().openThread(threadRef, targetThreadId);
    focusOpenedPanelThread(threadRef, targetThreadId);
  };

  const openInMain = (targetThreadId: ThreadId) => {
    if (targetThreadId === threadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, targetThreadId)),
    });
  };

  const stopTarget = async (stopKey: string, target: PanelSubagentStopTarget) => {
    if (stoppingId !== null) return;
    setStoppingId(stopKey);
    const result =
      target.kind === "workflow"
        ? await stopWorkflowCommand({
            environmentId,
            input: target.input,
          })
        : await interruptTurn({
            environmentId,
            input: target.input,
          });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          target.kind === "workflow" ? gt`Could not stop workflow` : gt`Could not stop subagent`,
      });
    }
  };

  const handleMergeBack = async (targetThreadId: ThreadId) => {
    if (!latestMergeBackRun || merging) return;
    setMerging(true);
    const location = router.latestLocation;
    const result = await mergeBack({
      environmentId,
      input: {
        sourceThreadId: threadId,
        targetThreadId,
        runId: latestMergeBackRun.id,
      },
    });
    setMerging(false);
    if (router.latestLocation !== location) return;
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not merge back` });
      return;
    }
    openInMain(targetThreadId);
  };

  const hasContent =
    visibleParentItems.length > 0 ||
    model.subagentLines.length > 0 ||
    visibleSideChats.length > 0 ||
    visibleRelatedThreads.length > 0;

  if (!hasContent) {
    if (familyReadState === "pending") {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
          <Spinner size="sm" />
          <p className="text-xs text-muted-foreground">
            <T>Loading subagents…</T>
          </p>
        </div>
      );
    }
    if (familyReadState === "failed") {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
          <BotIcon aria-hidden className="size-6 text-muted-foreground/60" />
          <p className="text-sm font-medium">
            <T>Could not load subagents</T>
          </p>
          <p className="max-w-60 text-xs text-muted-foreground">
            <T>The thread family could not be loaded from this environment.</T>
          </p>
          <Button
            size="xs"
            variant="outline"
            onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
          >
            <T>Retry</T>
          </Button>
        </div>
      );
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <BotIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>No subagents yet</T>
        </p>
        <p className="max-w-60 text-xs text-muted-foreground">
          <T>
            Subagents delegated or started from this thread land here, along with their nested
            agents and lineage.
          </T>
        </p>
      </div>
    );
  }

  const hasMultipleSections =
    Number(visibleParentItems.length > 0) +
      Number(model.subagentLines.length > 0) +
      Number(visibleSideChats.length > 0) +
      Number(visibleRelatedThreads.length > 0) >
    1;

  const statusSummary = summarizeSubagentStatuses(model.summary.statuses, m);
  const nonSubagentCount =
    visibleParentItems.length + visibleSideChats.length + visibleRelatedThreads.length;

  return (
    <TooltipProvider>
      <div data-testid="thread-subagents-panel" className="flex h-full min-h-0 flex-col">
        <ScrollArea scrollFade className="min-h-0 flex-1">
          <div className="flex flex-col p-1.5">
            {visibleParentItems.length > 0 ? (
              <section aria-label={gt`Parent thread`} className="flex flex-col">
                <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                  <T>Parent</T>
                </h2>
                <ul className="m-0 flex list-none flex-col p-0">
                  {visibleParentItems.map((item) =>
                    item.kind === "delegated-from" ? (
                      <DelegatedFromPanelRow
                        key={item.key}
                        delegatedFrom={item.delegatedFrom}
                        fallbackLabel={currentThread?.linkOrigin?.label}
                        anyInstanceBadge={anyInstanceBadge}
                      />
                    ) : (
                      <RelatedThreadRow
                        key={item.key}
                        item={item}
                        resolvedTitle={resolvedTitles[item.threadId]}
                        anyInstanceBadge={anyInstanceBadge}
                        canMerge={latestMergeBackRun !== null}
                        merging={merging}
                        onMerge={
                          item.isMergeTarget ? () => void handleMergeBack(item.threadId) : undefined
                        }
                        onOpenInMain={openInMain}
                      />
                    ),
                  )}
                </ul>
              </section>
            ) : null}

            {model.subagentLines.length > 0 ? (
              <section
                aria-label={gt`Subagents`}
                className={cn(
                  "flex flex-col",
                  visibleParentItems.length > 0 && "mt-2 border-t border-border/60 pt-2",
                )}
              >
                {hasMultipleSections ? (
                  <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                    <T>Subagents</T>
                  </h2>
                ) : null}
                <ul className="m-0 flex list-none flex-col p-0">
                  {model.subagentLines.map((line) =>
                    line.kind === "remote-subagent" ? (
                      <RemoteSubagentPanelRow
                        key={line.key}
                        line={line}
                        threadRef={threadRef}
                        provider={providersByEnvironment
                          .get(line.agent.remoteChild.environmentId)
                          ?.find((entry) => entry.instanceId === line.agent.providerInstanceId)}
                      />
                    ) : (
                      <LocalSubagentRow
                        key={line.key}
                        line={line}
                        threadRef={threadRef}
                        parentThread={currentThread}
                        parentProject={currentProject}
                        projects={projects}
                        providers={providers}
                        providerEntries={providerEntries}
                        resolvedTitles={resolvedTitles}
                        openSurfaceIds={openSurfaceIds}
                        workflowMemberDescendants={model.workflowMemberDescendants}
                        stoppingId={stoppingId}
                        canOperate={canOperate}
                        canOperateWorkflow={canOperateWorkflow}
                        onOpenInPanel={openInPanel}
                        onOpenInMain={openInMain}
                        onStopTarget={(stopKey, target) => void stopTarget(stopKey, target)}
                      />
                    ),
                  )}
                </ul>
              </section>
            ) : null}

            {visibleSideChats.length > 0 ? (
              <section
                aria-label={gt`Side chats`}
                className={cn(
                  "flex flex-col",
                  (visibleParentItems.length > 0 || model.subagentLines.length > 0) &&
                    "mt-2 border-t border-border/60 pt-2",
                )}
              >
                <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                  <T>Side chats</T>
                </h2>
                <ul className="m-0 flex list-none flex-col p-0">
                  {visibleSideChats.map((item) => (
                    <RelatedThreadRow
                      key={item.key}
                      item={item}
                      resolvedTitle={resolvedTitles[item.threadId]}
                      anyInstanceBadge={anyInstanceBadge}
                      canMerge={false}
                      merging={false}
                      onOpenInPanel={openInPanel}
                      onOpenInMain={openInMain}
                    />
                  ))}
                </ul>
              </section>
            ) : null}

            {visibleRelatedThreads.length > 0 ? (
              <section
                aria-label={gt`Related threads`}
                className={cn(
                  "flex flex-col",
                  (visibleParentItems.length > 0 ||
                    model.subagentLines.length > 0 ||
                    visibleSideChats.length > 0) &&
                    "mt-2 border-t border-border/60 pt-2",
                )}
              >
                <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                  <T>Related</T>
                </h2>
                <ul className="m-0 flex list-none flex-col p-0">
                  {visibleRelatedThreads.map((item) => (
                    <RelatedThreadRow
                      key={item.key}
                      item={item}
                      resolvedTitle={resolvedTitles[item.threadId]}
                      anyInstanceBadge={anyInstanceBadge}
                      canMerge={false}
                      merging={false}
                      onOpenInMain={openInMain}
                    />
                  ))}
                </ul>
              </section>
            ) : null}
            {familyReadState === "failed" ? (
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 px-2 pt-2 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">
                  <T>Could not load subagents</T>
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
                >
                  <T>Retry</T>
                </Button>
              </div>
            ) : null}
          </div>
        </ScrollArea>

        <footer className="flex items-center justify-between border-t border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate tabular-nums">
            {model.summary.totalSubagents > 0 ? (
              <>
                {statusSummary}
                {model.summary.attentionCount > 0 ? (
                  <span className="text-info">
                    {" · "}
                    {gt`${plural(
                      { count: model.summary.attentionCount },
                      {
                        one: part`${{ count: model.summary.attentionCount }} needs attention`,
                        other: part`${{ count: model.summary.attentionCount }} need attention`,
                      },
                    )}`}
                  </span>
                ) : null}
                {" · "}
                {gt`${plural(
                  { count: model.summary.totalSubagents },
                  {
                    one: part`${{ count: model.summary.totalSubagents }} subagent`,
                    other: part`${{ count: model.summary.totalSubagents }} subagents`,
                  },
                )}`}
              </>
            ) : (
              gt`${plural(
                { count: nonSubagentCount },
                {
                  one: part`${{ count: nonSubagentCount }} related thread`,
                  other: part`${{ count: nonSubagentCount }} related threads`,
                },
              )}`
            )}
          </span>
        </footer>
      </div>
    </TooltipProvider>
  );
}
