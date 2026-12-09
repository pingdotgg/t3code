import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { formatModelSlugName } from "@t3tools/shared/model";
import { CheckIcon, ChevronDownIcon, FolderGit2Icon, GitBranchIcon, Undo2Icon } from "lucide-react";
import { useId, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { useChildThreadInputs, useProject, useThreadShell } from "../../state/entities";
import { useEnvironment, useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTime } from "../../timestampFormat";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ThreadStatusLabel } from "../ThreadStatusIndicators";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  expandedSubagentKeys,
  subagentExpansionContext,
  toggledSubagentOverrides,
  type SubagentOverrides,
} from "./subagentExpansion.logic";
import { indexSidebarSubagents, sidebarSubagentKey } from "./subagentIndex.logic";

type ThreadShell = EnvironmentThreadShell;
type SubagentsByParent = ReadonlyMap<string, readonly ThreadShell[]>;
const keyOf = sidebarSubagentKey;

function sidebarSubagentAncestors(
  parentByChild: ReadonlyMap<string, string> | undefined,
  activeKey: string | null,
): ReadonlySet<string> {
  const ancestors = new Set<string>();
  if (!parentByChild || activeKey === null) return ancestors;
  let parent = parentByChild.get(activeKey);
  while (parent !== undefined) {
    if (parent === activeKey || ancestors.has(parent)) return new Set();
    ancestors.add(parent);
    parent = parentByChild.get(parent);
  }
  return ancestors;
}

export function useSidebarSubagentTree(
  threads: readonly ThreadShell[],
  delegatedUnderParent: ReadonlySet<string>,
  activeKey: string | null,
  enabled: boolean,
  // Parents a sidebar filter opens so its matching subagents show; `token` names the filter.
  reveal: { readonly keys: ReadonlySet<string>; readonly token: string } | null = null,
) {
  const index = enabled ? indexSidebarSubagents(threads, delegatedUnderParent) : null;
  const ancestors = sidebarSubagentAncestors(index?.parentByChild, activeKey);
  // A manual collapse on the active path wins for that conversation (and that filter).
  const [overrides, setOverrides] = useState<SubagentOverrides>(() => new Map());
  const forced = reveal === null ? ancestors : new Set([...ancestors, ...reveal.keys]);
  const context = subagentExpansionContext(activeKey, reveal?.token ?? null);
  const expanded = expandedSubagentKeys(overrides, forced, context);
  const revealsActive = ancestors.size > 0 && [...ancestors].every((key) => expanded.has(key));
  const toggle = useStableCallback((key: string) => {
    setOverrides((previous) => toggledSubagentOverrides(previous, expanded, forced, context, key));
  });
  return { childrenByParent: index?.childrenByParent, expanded, revealsActive, toggle };
}

export function SidebarSubagentToggle(props: {
  expanded: boolean;
  count: number;
  rowKey: string;
  onToggle: () => void;
}) {
  const gt = useGT();
  const requests = useChildThreadInputs(parseScopedThreadKey(props.rowKey));
  const needsAttention = requests.some(
    (child) =>
      !child.lineage.sideChat && !child.lineage.workflowStep && child.settledOverride !== "settled",
  );
  const label = props.expanded
    ? gt`Collapse subagents (${{ count: props.count }})`
    : gt`Expand subagents (${{ count: props.count }})`;
  return (
    <button
      type="button"
      aria-label={needsAttention ? `${label}. ${gt`A subagent needs attention`}` : label}
      data-sidebar-action-for={props.rowKey}
      data-sidebar-disclosure-for={props.rowKey}
      aria-expanded={props.expanded}
      onClick={props.onToggle}
      className="flex h-6 w-10 shrink-0 cursor-pointer items-center justify-end gap-0.5 rounded-sm px-1 text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="text-3xs tabular-nums">{props.count}</span>
      <ChevronDownIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0",
          props.expanded && "rotate-180",
          needsAttention && "text-warning-foreground",
        )}
      />
    </button>
  );
}

type BranchProps = {
  threads: readonly ThreadShell[];
  parent: ThreadShell;
  childrenByParent: SubagentsByParent;
  expanded: ReadonlySet<string>;
  activeKey: string | null;
  onToggle: (key: string) => void;
  onOpen: (thread: ScopedThreadRef) => void;
  onUnsettle: (thread: ScopedThreadRef) => void;
  onSettle: (thread: ScopedThreadRef) => void;
  revealActiveRow: (row: HTMLElement | null, rowKey: string) => (() => void) | undefined;
  /** A filter's matches in this tree: the groups holding them open, so the list shows them. */
  matchKeys?: ReadonlySet<string> | undefined;
  className?: string | undefined;
};

function isCompletedSubagent(thread: ThreadShell): boolean {
  return (
    thread.latestRun?.status === "completed" &&
    !threadRuntimeIsActive(thread.runtime) &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    thread.pendingSubagentRequest == null &&
    !thread.hasActionableProposedPlan &&
    thread.pendingBackgroundTasks.length === 0
  );
}

function subagentNeedsAttention(thread: ThreadShell): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null
  );
}

/** The children a branch lists in place, settled ones included so the parent > child tree stays whole. */
export function unsettledSubagents(
  children: readonly ThreadShell[] | undefined,
): readonly ThreadShell[] | undefined {
  return children === undefined || children.length === 0 ? undefined : children;
}

/** Each parent's settled subagents, for the bottom of the list; `parents` gives list order. */
export function settledSubagentGroups(
  parents: readonly ThreadShell[],
  childrenByParent: SubagentsByParent | undefined,
): Array<{ parent: ThreadShell; threads: ThreadShell[] }> {
  if (childrenByParent === undefined) return [];
  const groups: Array<{ parent: ThreadShell; threads: ThreadShell[] }> = [];
  const seen = new Set<string>();
  const visit = (parent: ThreadShell) => {
    const key = keyOf(parent);
    if (seen.has(key)) return;
    seen.add(key);
    const children = childrenByParent.get(key) ?? [];
    for (const child of children) visit(child);
  };
  for (const parent of parents) if (parent.settledOverride !== "settled") visit(parent);
  return groups;
}

/**
 * Settled subagents at the bottom of the list, below every active thread: one folded group per
 * parent, named after it, so the thread > subagent hierarchy stays readable.
 */
export function SidebarSettledSubagents({
  groups,
  ...branch
}: Omit<BranchProps, "threads" | "parent" | "matchKeys"> & {
  groups: ReadonlyArray<{ parent: ThreadShell; threads: readonly ThreadShell[] }>;
}) {
  return groups.map(({ parent, threads }) => (
    <li className="list-none" key={keyOf(parent)} data-settled-subagents-for={keyOf(parent)}>
      <ul className="list-none">
        <SubagentGroup {...branch} parent={parent} threads={threads} kind="settled" />
      </ul>
    </li>
  ));
}

export function SidebarSubagentBranch({ threads, className, ...branch }: BranchProps) {
  const attention: ThreadShell[] = [];
  const running: ThreadShell[] = [];
  const active: ThreadShell[] = [];
  const completed: ThreadShell[] = [];
  for (const thread of threads) {
    if (thread.settledOverride === "settled") completed.push(thread);
    else if (subagentNeedsAttention(thread)) attention.push(thread);
    else if (isCompletedSubagent(thread)) completed.push(thread);
    else {
      const isWorking =
        threadRuntimeIsActive(thread.runtime) || thread.pendingBackgroundTasks.length > 0;
      (isWorking ? running : active).push(thread);
    }
  }
  return (
    <ul className={cn("ms-5 list-none border-s border-sidebar-border ps-1.5", className)}>
      {attention.map((thread) => (
        <SidebarSubagentRow key={keyOf(thread)} thread={thread} {...branch} />
      ))}
      {running.length > 0 && <SubagentGroup {...branch} threads={running} kind="working" />}
      {active.length > 0 && <SubagentGroup {...branch} threads={active} kind="idle" />}
      {completed.length > 0 && <SubagentGroup {...branch} threads={completed} kind="completed" />}
    </ul>
  );
}

function groupContains(
  threads: readonly ThreadShell[],
  childrenByParent: SubagentsByParent,
  wanted: (key: string) => boolean,
): boolean {
  const remaining = [...threads];
  const seen = new Set<string>();
  for (const thread of remaining) {
    const key = keyOf(thread);
    if (seen.has(key) || thread.settledOverride === "settled") continue;
    if (wanted(key)) return true;
    seen.add(key);
    remaining.push(...(childrenByParent.get(key) ?? []));
  }
  return false;
}

function SubagentGroup({
  threads,
  kind,
  ...branch
}: BranchProps & { kind: "working" | "idle" | "completed" | "settled" }) {
  const gt = useGT();
  // Null until the user toggles: then the group opens only for a filter's match.
  const [manuallyExpanded, setManuallyExpanded] = useState<boolean | null>(null);
  const containsActive =
    kind !== "settled" &&
    branch.activeKey !== null &&
    groupContains(threads, branch.childrenByParent, (key) => key === branch.activeKey);
  const { matchKeys } = branch;
  const containsMatch =
    kind !== "settled" &&
    matchKeys !== undefined &&
    matchKeys.size > 0 &&
    groupContains(threads, branch.childrenByParent, (key) => matchKeys.has(key));
  const expanded = containsActive || (manuallyExpanded ?? containsMatch);
  const parentKey = keyOf(branch.parent);
  const groupKey = `${kind}-subagents:${parentKey}`;
  return (
    <li>
      <button
        type="button"
        data-sidebar-row={groupKey}
        data-sidebar-parent={parentKey}
        aria-expanded={expanded}
        aria-disabled={containsActive || undefined}
        onClick={() => {
          if (!containsActive) setManuallyExpanded(!expanded);
        }}
        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-2 text-start text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {kind === "working" && gt`Running (${{ count: threads.length }})`}
        {kind === "idle" && gt`Idle (${{ count: threads.length }})`}
        {kind === "completed" && gt`Done (${{ count: threads.length }})`}
        {kind === "settled" && (
          <span className="min-w-0 truncate">
            {gt`${{ title: branch.parent.title }}: settled subagents (${{ count: threads.length }})`}
          </span>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn("ms-auto size-3 shrink-0", expanded && "rotate-180")}
        />
      </button>
      {expanded && (
        <ul className="ms-3 list-none border-s border-sidebar-border ps-1">
          {threads.map((thread) => (
            <SidebarSubagentRow
              key={keyOf(thread)}
              thread={thread}
              {...branch}
              navigationParent={groupKey}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function SidebarSubagentRow({
  thread,
  navigationParent,
  ...branch
}: Omit<BranchProps, "threads"> & { thread: ThreadShell; navigationParent?: string }) {
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const key = scopedThreadKey(ref);
  const detailsId = useId();
  const settled = false;
  const children = unsettledSubagents(branch.childrenByParent.get(key));
  const expanded = branch.expanded.has(key);
  const active = branch.activeKey === key;
  const isolated =
    thread.worktreePath != null &&
    (thread.environmentId !== branch.parent.environmentId ||
      thread.worktreePath !== branch.parent.worktreePath);
  return (
    <li>
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          ref={active ? (row) => branch.revealActiveRow(row, key) : undefined}
          data-sidebar-row={key}
          data-sidebar-parent={navigationParent ?? keyOf(branch.parent)}
          aria-current={active ? "page" : undefined}
          aria-describedby={detailsId}
          aria-disabled={settled || undefined}
          onClick={() => {
            if (!settled) branch.onOpen(ref);
          }}
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer flex-col items-stretch gap-0.5 rounded-(--control-radius) px-2 py-1.5 text-start text-sm text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            active && "bg-sidebar-row-active font-medium",
            settled && "cursor-default opacity-70",
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate">{thread.title}</span>
            <SidebarSubagentIndicators thread={thread} isolated={isolated} />
          </span>
          <SidebarSubagentDetails id={detailsId} thread={thread} parent={branch.parent} />
        </button>
        {(settled || children) && (
          <SubagentTriageButton
            threadRef={ref}
            settled={settled}
            onAction={settled ? branch.onUnsettle : branch.onSettle}
          />
        )}
        {children && (
          <SidebarSubagentToggle
            count={children.length}
            rowKey={key}
            expanded={expanded}
            onToggle={() => branch.onToggle(key)}
          />
        )}
      </div>
      {expanded && children && (
        <SidebarSubagentBranch {...branch} parent={thread} threads={children} />
      )}
    </li>
  );
}

function SubagentTriageButton({
  threadRef,
  settled,
  onAction,
}: {
  threadRef: ScopedThreadRef;
  settled: boolean;
  onAction: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const label = settled ? gt`Un-settle thread` : gt`Settle thread`;
  const Icon = settled ? Undo2Icon : CheckIcon;
  if (!canOperate && !settled) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-disabled={!canOperate || undefined}
            data-sidebar-action-for={scopedThreadKey(threadRef)}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:opacity-50"
            onClick={() => {
              if (canOperate) onAction(threadRef);
            }}
          />
        }
      >
        <Icon aria-hidden className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup>
        {canOperate ? label : gt`Un-settle requires permission to manage threads.`}
      </TooltipPopup>
    </Tooltip>
  );
}

function SidebarSubagentDetails({
  id,
  thread,
  parent,
}: {
  id: string;
  thread: ThreadShell;
  parent: ThreadShell;
}) {
  const gt = useGT();
  const messages = useMessages();
  const now = useNowMinute();
  const providers = useEnvironmentProviders();
  const machineChanged = thread.environmentId !== parent.environmentId;
  const project = useProject(
    machineChanged || thread.projectId !== parent.projectId
      ? scopeProjectRef(thread.environmentId, thread.projectId)
      : null,
  );
  const environment = useEnvironment(machineChanged ? thread.environmentId : null);
  const selection = thread.modelSelection;
  const providerId = thread.runtime?.providerInstanceId ?? selection.instanceId;
  const provider = providers
    .get(thread.environmentId)
    ?.find((entry) => entry.instanceId === providerId);
  const model = provider?.models.find((entry) => entry.slug === selection.model);
  const modelLabel = model
    ? getTriggerDisplayModelName(model, provider?.driver)
    : formatModelSlugName(selection.model);
  const effort = selection.options?.find(
    ({ id }) => id === "reasoningEffort" || id === "effort",
  )?.value;
  const pr =
    resolveThreadCurrentPullRequestLink(thread.pullRequests) ??
    thread.linkedPullRequest ??
    thread.branchPullRequest;
  const activity = formatRelativeTime(
    resolveThreadActivityTimestamp(thread) ?? thread.updatedAt,
    Date.parse(now),
    messages,
  );
  return (
    <span
      id={id}
      aria-hidden
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-secondary-label text-xs"
    >
      {provider && (
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={resolveProviderInstanceDisplayName(provider)}
          acpRegistryIconUrl={provider.iconUrl}
          size="compact"
        />
      )}
      {modelLabel && (
        <Tooltip>
          <TooltipTrigger render={<span className="shrink-0" />}>
            <span aria-hidden>{modelLabel.match(/\p{L}/u)?.[0]?.toUpperCase()}</span>
            <span className="sr-only">{modelLabel}</span>
            {typeof effort === "string" && ` · ${effort}`}
          </TooltipTrigger>
          <TooltipPopup>{modelLabel}</TooltipPopup>
        </Tooltip>
      )}
      {thread.branch && thread.branch !== parent.branch && (
        <span className="inline-flex min-w-0 items-center gap-1">
          <GitBranchIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{thread.branch}</span>
        </span>
      )}
      {pr && (
        <span className="inline-flex shrink-0 items-center gap-1">
          <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
          {gt`PR #${{ number: pr.number }}`}
        </span>
      )}
      {project && <span className="truncate">{project.title}</span>}
      {environment && <span className="truncate">{environment.label}</span>}
      {activity && (
        <span className="shrink-0 tabular-nums" aria-label={activity.label}>
          {activity.value}
        </span>
      )}
    </span>
  );
}

function SidebarSubagentIndicators({
  thread,
  isolated,
}: {
  thread: ThreadShell;
  isolated: boolean;
}) {
  const gt = useGT();
  const liveThread = useThreadShell(scopeThreadRef(thread.environmentId, thread.id)) ?? thread;
  const status = resolveThreadStatusPill({ thread: liveThread });
  const worktreeLabel = gt`Separate worktree`;
  return (
    <>
      {status && <ThreadStatusLabel status={status} compact />}
      {isolated && (
        <Tooltip>
          <TooltipTrigger render={<span className="shrink-0 text-sidebar-muted-foreground" />}>
            <FolderGit2Icon aria-hidden className="size-3.5" />
            <span className="sr-only">{worktreeLabel}</span>
          </TooltipTrigger>
          <TooltipPopup>{worktreeLabel}</TooltipPopup>
        </Tooltip>
      )}
    </>
  );
}
