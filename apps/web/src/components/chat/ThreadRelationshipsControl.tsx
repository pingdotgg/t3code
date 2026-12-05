import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { runInNewLayoutTab } from "../../layout/layoutStore";
import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ThreadDetailsSqueezeList } from "./ThreadDetailsSqueezeList";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  deriveProviderSubagentStatus,
  formatSubagentEffort,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
  threadRelationshipRowStatus,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  selectLatestSubagentsByChildThread,
  type ThreadRelationshipEdge,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  canDetachThreadProviderSession,
  resolveLatestMergeBackRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  NodeId,
  type EnvironmentId,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { groupBy } from "effect/Array";
import * as DateTime from "effect/DateTime";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  BotIcon,
  EllipsisIcon,
  CornerLeftUpIcon,
  GitForkIcon,
  HistoryIcon,
  MessagesSquareIcon,
  PlusIcon,
  SquareIcon,
  UnplugIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { MessageResolver } from "~/i18n/messages";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import {
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadRelationshipShells,
  useReopenedRemoteTasks,
  useHiddenThreadKeys,
  useAnyEnvironmentHiding,
} from "../../state/entities";
import {
  useEnvironment,
  useEnvironmentMachines,
  useEnvironmentProviders,
} from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { serverEnvironment } from "../../state/server";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  hasInstanceBadge,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { threadEnvironment } from "../../state/threads";
import { orchestrationEnvironment, threadTitlesRead } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentQuery } from "../../state/query";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { ThreadLineageWorkflowRow } from "./ThreadLineageWorkflowRow";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";

import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { Spinner } from "../ui/spinner";
import { getTriggerDisplayModelName } from "./providerIconUtils";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import {
  THREAD_DETAILS_PANEL_ACTION_GROUP_CLASS,
  THREAD_DETAILS_PANEL_META_CLASS,
} from "./threadDetailsPanelStyles";

// Page inline relationships and previous agents so long histories stay bounded inside the card.
const THREAD_LINEAGE_INITIAL_COUNT = 6;
const THREAD_LINEAGE_PAGE_COUNT = 12;
// Two lines fill the 40px row; the multiline variant's padding on top would space the rows apart.
const THREAD_LINEAGE_ROW_CLASS = "h-auto min-h-10 flex-1 sm:h-auto sm:min-h-10";

function resolveThreadLineageWindow<Row>(
  rows: ReadonlyArray<Row>,
  visibleCount: number,
): { readonly visibleRows: ReadonlyArray<Row>; readonly hiddenCount: number } {
  const visibleRows = rows.slice(0, visibleCount);
  return { visibleRows, hiddenCount: rows.length - visibleRows.length };
}

function ThreadLineageRowList(props: {
  readonly id?: string;
  readonly hiddenCount: number;
  readonly onShowMore: () => void;
  readonly rows: ReadonlyArray<ReactNode>;
  /** Lets a squeezed card shorten the list; see ThreadDetailsSqueezeList. */
  readonly squeeze?:
    | Omit<ComponentProps<typeof ThreadDetailsSqueezeList>, "rows" | "footer" | "renderRows">
    | undefined;
}) {
  const gt = useGT();
  const listRef = useRef<HTMLUListElement>(null);
  const showMore = () => {
    const exhausting = props.hiddenCount <= THREAD_LINEAGE_PAGE_COUNT;
    props.onShowMore();
    // The button unmounts on the final page; focus the list so focus isn't dropped.
    if (exhausting) listRef.current?.focus({ preventScroll: true });
  };
  // The list grows by page and the details panel scrolls it; a nested scroller would trap the wheel.
  const list = (rows: ReadonlyArray<ReactNode>, part: "rows" | "rest" = "rows") => (
    <ul
      ref={part === "rows" ? listRef : undefined}
      id={part === "rows" ? props.id : undefined}
      tabIndex={-1}
      aria-label={gt`Related threads`}
      className="m-0 flex flex-col gap-0.5 list-none overflow-x-clip p-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      {rows}
    </ul>
  );
  const paging =
    props.hiddenCount > 0 ? (
      <ThreadDetailsControl onClick={showMore} tone="muted">
        <PlusIcon aria-hidden className="size-4 shrink-0" />
        <T>
          Show <Var>{Math.min(props.hiddenCount, THREAD_LINEAGE_PAGE_COUNT)}</Var> more
        </T>
      </ThreadDetailsControl>
    ) : null;
  if (props.squeeze)
    return (
      <ThreadDetailsSqueezeList
        {...props.squeeze}
        rows={props.rows}
        footer={paging}
        renderRows={list}
      />
    );
  return (
    <>
      {list(props.rows)}
      {paging}
    </>
  );
}

type RemoteSubagent = OrchestrationV2Subagent & {
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
};

/** A task delegated to a linked environment has no thread here, so it gets its own row kind. */
type LineageRow = ThreadRelationshipWalkRow | { readonly remote: RemoteSubagent };

const lineageRowStatus = (row: LineageRow) =>
  "remote" in row ? row.remote.status : row.edge.status;

const isFinishedAgentStatus = (status: string | null | undefined) =>
  ["completed", "failed", "error", "cancelled", "interrupted", "idle"].includes(status ?? "");

function ThreadLineageGroup<Row extends LineageRow>(props: {
  readonly id: string;
  readonly threadKey: string;
  readonly label: string | null;
  readonly rows: ReadonlyArray<Row>;
  readonly active?: boolean;
  readonly expanded?: boolean;
  readonly onExpandedChange?: ((expanded: boolean) => void) | undefined;
  readonly children: (rows: ReadonlyArray<Row>) => ReadonlyArray<ReactNode>;
}) {
  const gt = useGT();
  const listId = useId();
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const expanded = props.onExpandedChange ? (props.expanded ?? false) : uncontrolledExpanded;
  const setExpanded = (next: boolean) => {
    if (props.onExpandedChange) props.onExpandedChange(next);
    else setUncontrolledExpanded(next);
  };
  const [visibleCount, setVisibleCount] = useState(THREAD_LINEAGE_INITIAL_COUNT);
  const { visibleRows, hiddenCount } = resolveThreadLineageWindow(props.rows, visibleCount);
  const failedCount = props.rows.filter((row) => {
    const status = lineageRowStatus(row);
    return status === "failed" || status === "error";
  }).length;
  if (props.rows.length === 0) return null;
  const rows = (
    <ThreadLineageRowList
      id={listId}
      hiddenCount={hiddenCount}
      onShowMore={() => setVisibleCount((count) => count + THREAD_LINEAGE_PAGE_COUNT)}
      rows={props.children(visibleRows)}
      // Previous agents open from their own row, so only the lists always shown are shortened.
      squeeze={
        props.label
          ? undefined
          : {
              id: `lineage:${props.id}`,
              threadKey: props.threadKey,
              // Running children and running side chats keep their rows longest.
              active: props.id === "active" || props.active === true,
              squeezable: visibleCount === THREAD_LINEAGE_INITIAL_COUNT,
              moreCount: hiddenCount,
              moreRows: () => props.children(props.rows.slice(visibleRows.length)),
            }
      }
    />
  );
  if (!props.label) return rows;
  return (
    <>
      <ThreadDetailsControl
        part="choice"
        chevronAlign="icon"
        className="h-8 min-h-8 sm:min-h-8 aria-expanded:[&>svg:last-child]:rotate-90"
        aria-label={props.label}
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        <HistoryIcon />
        <MenuItemLabel className="min-w-0 flex-1">
          {gt`${plural(
            { count: props.rows.length },
            {
              one: part`${{ count: props.rows.length }} previous agent`,
              other: part`${{ count: props.rows.length }} previous agents`,
            },
          )}`}
        </MenuItemLabel>
        {failedCount > 0 ? (
          <span className={`${THREAD_DETAILS_PANEL_META_CLASS} text-destructive-foreground`}>
            <T>
              <Var>{failedCount}</Var> failed
            </T>
          </span>
        ) : null}
      </ThreadDetailsControl>
      {expanded ? rows : null}
    </>
  );
}

function relationshipLabel(
  edge: ThreadRelationshipEdge,
  currentThreadId: ThreadId,
  resolve: MessageResolver,
) {
  if (edge.kind === "transfer") return resolve(msg("Context transfer"));
  if (edge.kind === "subagent") {
    return edge.sourceThreadId === currentThreadId
      ? resolve(msg("Subagent"))
      : resolve(msg("Parent agent"));
  }
  return edge.sourceThreadId === currentThreadId
    ? resolve(msg({ context: "noun, a forked thread" })`Fork`)
    : resolve(msg("Parent thread"));
}

function relationshipHint(
  edge: ThreadRelationshipEdge,
  currentThreadId: ThreadId,
  sideChat: boolean,
  resolve: MessageResolver,
) {
  if (sideChat) return resolve(msg("Open side chat"));
  if (edge.kind === "transfer") return resolve(msg("Open context transfer in this chat"));
  if (edge.kind === "subagent") {
    return edge.sourceThreadId === currentThreadId
      ? resolve(msg("Open subagent"))
      : resolve(msg("Open parent agent in this chat"));
  }
  return edge.sourceThreadId === currentThreadId
    ? resolve(msg("Open fork in this chat"))
    : resolve(msg("Open parent thread in this chat"));
}

function relationshipThreadTitle(input: {
  readonly title: string;
  readonly isSubagent: boolean;
}): string {
  if (!input.isSubagent) return input.title;
  return formatSubagentDisplayTitle(input.title);
}

/** The full title, since the row truncates it, with what a click does. */
function LineageTooltipContent(props: { readonly title: string; readonly hint: ReactNode }) {
  return (
    <>
      <span className="block text-meta">{props.title}</span>
      <span className="block text-muted-foreground">{props.hint}</span>
    </>
  );
}

function LineageSubagentTooltip({
  childRef,
  ...props
}: Omit<ComponentProps<typeof SubagentTooltipContent>, "provider"> & {
  readonly childRef: ScopedThreadRef;
}) {
  // Idle children may be omitted from the shell. Read their family only while the card is open.
  const family = useEnvironmentQuery(
    props.origin === "app_owned" && props.childThread === undefined
      ? orchestrationEnvironment.threadFamily({
          environmentId: childRef.environmentId,
          input: { threadId: childRef.threadId },
        })
      : null,
  );
  const child =
    props.childThread ?? family.data?.threads.find((thread) => thread.id === childRef.threadId);
  const selection = props.origin === "app_owned" ? child?.modelSelection : undefined;
  const providerInstanceId = selection?.instanceId ?? props.providerInstanceId;
  const provider = props.providers?.find((provider) => provider.instanceId === providerInstanceId);
  return (
    <SubagentTooltipContent
      {...props}
      model={selection?.model ?? props.model}
      providerInstanceId={providerInstanceId}
      modelSelection={selection ?? props.modelSelection}
      provider={provider}
      driver={provider?.driver ?? props.driver}
      childThread={child}
    />
  );
}

function currentSubagent<Agent extends RuntimeSubagent>(
  agent: Agent | undefined,
  childThread: OrchestrationV2ThreadShell | null | undefined,
): Agent | undefined {
  if (!agent || !childThread || isOrchestrationV2WorkActive(agent.status)) return agent;
  const liveStatus =
    childThread.activityRunStatus ?? (childThread.status === "queued" ? "queued" : null);
  const newerRun =
    childThread.latestRunRequestedAt &&
    DateTime.toEpochMillis(childThread.latestRunRequestedAt) >
      Date.parse(agent.completedAt ?? agent.startedAt ?? agent.updatedAt);
  if (!liveStatus && !newerRun) return agent;
  const status = liveStatus ?? childThread.status;
  const startedAt = liveStatus ? childThread.activityRunStartedAt : childThread.latestRunStartedAt;
  const completedAt = liveStatus ? null : childThread.latestRunCompletedAt;
  return {
    ...agent,
    status:
      status === "preparing" || status === "starting" || status === "queued"
        ? "pending"
        : status === "rolled_back"
          ? "interrupted"
          : status,
    startedAt: startedAt ? DateTime.formatIso(startedAt) : null,
    completedAt: completedAt ? DateTime.formatIso(completedAt) : null,
    progress: null,
    result: null,
    error: null,
  };
}

/**
 * A task delegated to a linked environment. It has no thread here, so it opens the thread there:
 * in place when this client is connected to that environment, else read-only through this one.
 */
function RemoteSubagentRow(props: {
  readonly agent: RemoteSubagent;
  /** The thread that delegated the task; its environment holds the link and its panel shows the read. */
  readonly parentRef: ScopedThreadRef;
  readonly provider: ServerProvider | undefined;
  readonly anyInstanceBadge: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { remoteChild } = props.agent;
  const childRef = scopeThreadRef(remoteChild.environmentId, remoteChild.threadId);
  const child = useQuietThreadShell(childRef);
  const connected = useEnvironment(remoteChild.environmentId)?.connection.phase === "connected";
  const titles = useEnvironmentQuery(
    connected && child === null
      ? orchestrationEnvironment.threadTitles({
          environmentId: childRef.environmentId,
          input: { threadIds: [childRef.threadId] },
        })
      : null,
  );
  const status = props.agent.status;
  const failed = status === "failed";
  const title = relationshipThreadTitle({
    title: child?.title ?? titles.data?.[childRef.threadId] ?? props.agent.title ?? gt`Subagent`,
    isSubagent: true,
  });
  const running = status === "pending" || status === "running" || status === "waiting";
  const [timing] = projectedSubagentsToRuntime([props.agent]);
  const machine = useEnvironmentMachines().get(remoteChild.environmentId) ?? "server";
  const providerModel = props.provider?.models.find((model) => model.slug === props.agent.model);
  const modelLabel = providerModel
    ? getTriggerDisplayModelName(providerModel, props.provider?.driver)
    : props.agent.model
      ? formatModelSlugName(props.agent.model)
      : null;
  // Older servers keep no selection on a remote task; the thread there still knows its own.
  const modelSelection = props.agent.modelSelection ?? child?.modelSelection;
  const effort = props.agent.model
    ? formatSubagentEffort({
        modelSlug: props.agent.model,
        modelSelection,
        provider: props.provider,
      })
    : null;
  // Same two lines as a local child: title and state, then where and what it runs on, and its time.
  const opener = useLinkedThreadOpener(props.parentRef, remoteChild, title);
  const trigger = useSideThreadTrigger();
  return (
    <li className="group relative flex min-h-9 items-center rounded-lg">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="row"
              className={THREAD_LINEAGE_ROW_CLASS}
              {...(opener ? trigger(opener.open, { panel: opener.mode === "linked" }) : {})}
            />
          }
        >
          <ThreadRelationshipIcon
            // The task's own driver here is only a "remote" label.
            driver={props.provider?.driver}
            provider={props.provider}
            anyInstanceBadge={props.anyInstanceBadge}
            fallbackIcon={BotIcon}
            // The machine it runs on rides the logo, so the second line lines up with local rows.
            badge={
              <EnvironmentMachineIcon
                kind={machine}
                aria-label={gt`On ${{ label: remoteChild.label }}`}
                className="size-2.5"
              />
            }
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-left text-label leading-4">
                {title}
              </span>
              {failed || running ? (
                <span className={THREAD_DETAILS_PANEL_META_CLASS}>
                  {failed ? (
                    <span className="text-destructive-foreground">
                      <T context="agent status">Failed</T>
                    </span>
                  ) : (
                    <Spinner
                      size="xs"
                      tone="muted"
                      aria-label={gt({ context: "agent status" })`Running`}
                    />
                  )}
                </span>
              ) : null}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-caption leading-4 text-muted-foreground">
              {props.agent.model ? <span className="min-w-0 truncate">{modelLabel}</span> : null}
              {effort ? <span className="shrink-0">{effort}</span> : null}
              {failed ? null : (
                <span className={THREAD_DETAILS_PANEL_META_CLASS}>
                  {timing && deriveSubagentElapsedMs(timing, 0) !== null ? (
                    <AgentElapsed agent={timing} compact />
                  ) : running ? null : (
                    threadRelationshipStatusLabel(status, m)
                  )}
                </span>
              )}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipPopup side="left">
          <LineageTooltipContent
            title={title}
            hint={
              opener?.mode === "linked"
                ? gt`Read the thread on ${{ label: remoteChild.label }}`
                : gt`Open on ${{ label: remoteChild.label }}`
            }
          />
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

/**
 * The thread on a linked environment whose agent delegated this one. It opens
 * there when this client is connected to that environment.
 */
function DelegatedFromRow(props: {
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
  // The title it had at delegation, until this client sees the parent itself.
  const parent = useQuietThreadShell(parentRef);
  const readParent = useAtomCommand(threadTitlesRead);
  const [opening, setOpening] = useState(false);
  const label = environment?.label ?? props.fallbackLabel;
  const title = parent?.title ?? delegatedFrom.title;
  // The parent may have been deleted there since delegation, and the shell can't
  // tell a deleted parent from one this client never loaded, so ask its environment.
  const openParent = async () => {
    if (opening) return;
    setOpening(true);
    const location = router.latestLocation;
    const result = await readParent({
      environmentId: delegatedFrom.environmentId,
      input: { threadIds: [delegatedFrom.threadId] },
    });
    setOpening(false);
    // The read can outlast the user's stay on this thread; a late answer must not pull them back.
    if (router.latestLocation !== location) return;
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not open the parent thread` });
      return;
    }
    // Deleted and unknown threads are absent from the titles.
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
    <li className="group relative flex min-h-9 items-center rounded-lg">
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="row"
              className="h-9 min-h-9 sm:min-h-9"
              aria-disabled={environment === null || undefined}
              onClick={() => {
                if (environment === null) return;
                void openParent();
              }}
            />
          }
        >
          <ThreadRelationshipIcon
            anyInstanceBadge={props.anyInstanceBadge}
            fallbackIcon={CornerLeftUpIcon}
            status={null}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-left text-label text-strong-foreground">
              {title}
            </span>
          </span>
          {label ? (
            <span className="max-w-1/2 shrink-0 truncate whitespace-nowrap text-caption text-muted-foreground">
              <T>
                on <Var>{label}</Var>
              </T>
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="left">
          <LineageTooltipContent
            title={title}
            hint={
              environment === null
                ? label
                  ? gt`Delegated from ${{ label }}. Connect to it to open the parent thread.`
                  : gt`Delegated from a linked environment. Connect to it to open the parent thread.`
                : gt`Open parent agent on ${{ label: environment.label }}`
            }
          />
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

function useThreadLineage(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly showLineage?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  const providersByEnvironment = useEnvironmentProviders();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const relationshipShells = useThreadRelationshipShells(ref);
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const allProjects = useProjects();
  const archived = useArchivedThreadSnapshots([props.environmentId]);
  const archivedShells = archived.snapshots.find(
    (entry) => entry.environmentId === props.environmentId,
  )?.snapshot.threads;
  const currentThread =
    projection?.thread ??
    relationshipShells.find((thread) => thread.id === props.threadId) ??
    archivedShells?.find((thread) => thread.id === props.threadId);
  const parentThreadId =
    currentThread?.forkedFrom?.type === "run"
      ? currentThread.forkedFrom.threadId
      : currentThread?.lineage.parentThreadId;
  const parentShell = parentThreadId
    ? (relationshipShells.find((thread) => thread.id === parentThreadId) ??
      archivedShells?.find((thread) => thread.id === parentThreadId))
    : undefined;
  const parentRef =
    parentShell && isProviderNativeSubagentThread(parentShell)
      ? scopeThreadRef(props.environmentId, parentShell.id)
      : null;
  const parentProjection = useQuietThreadProjection(parentRef)?.projection;
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack);
  const stopSession = useAtomCommand(threadEnvironment.stopSession);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const [busyAction, setBusyAction] = useState<"merge" | "detach" | null>(null);
  const mergeErrorToastId = useRef<string | null>(null);
  const detachErrorToastId = useRef<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [expandedPreviousKey, setExpandedPreviousKey] = useState<string | null>(null);
  const threadScopeKey = scopedThreadKey(ref);
  const previousExpanded = expandedPreviousKey === threadScopeKey;
  // Derive graphs after hooks to preserve their compiler cache.
  const providers = providersByEnvironment.get(props.environmentId);
  const derivedProviderEntries = deriveProviderInstanceEntries(providers ?? []);
  const providerEntries = settings
    ? applyProviderInstanceSettings(
        derivedProviderEntries,
        settings,
        currentThread?.projectId ?? null,
      )
    : derivedProviderEntries;
  const projects = allProjects.filter((project) => project.environmentId === props.environmentId);
  const parentNativeStatus = parentProjection
    ? deriveProviderSubagentStatus(parentProjection)?.status
    : undefined;
  const projected = projection?.subagents ?? [];
  const runtimeSubagents = projectedSubagentsToRuntime(projected);
  const byId = new Map(runtimeSubagents.map((agent) => [agent.id, agent]));
  const subagentsByThreadId = new Map(
    [...selectLatestSubagentsByChildThread(projected).entries()].map(
      ([childThreadId, subagent]) => [
        childThreadId,
        {
          ...byId.get(subagent.id)!,
          id: subagent.id,
          threadId: subagent.threadId,
          runId: subagent.runId,
          nativeTaskRef: subagent.nativeTaskRef,
          nativeStatus: subagent.status,
          driver: subagent.driver,
          providerInstanceId: subagent.providerInstanceId,
          origin: subagent.origin,
          modelSelection: subagent.modelSelection,
        },
      ],
    ),
  );
  const workflowGroupsById = new Map(
    deriveWorkflowGroups(runtimeSubagents, m).map((group) => [group.workflow.id, group]),
  );
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    ...relationshipShells,
    ...(archivedShells ?? []),
  ];
  const graph = deriveThreadRelationshipGraph({ threads: shells, projection });
  const isHiddenRelation = (threadId: ThreadId) =>
    hiddenKeys.has(threadKey({ environmentId: props.environmentId, threadId }));
  // While hiding, an unloaded parent, fork or transfer may be hidden; unloaded subagent
  // children (idle, left out of the shell) follow this visible thread, so they stay.
  const isHiddenUnloadedRelation = (row: { threadId: ThreadId; edge: ThreadRelationshipEdge }) =>
    hidingAnywhere &&
    graph.nodes.get(row.threadId)?.missing === true &&
    (row.edge.kind !== "subagent" || isParentThreadRelationship(row.edge, props.threadId));
  const currentProject = projects.find((project) => project.id === currentThread?.projectId);
  const latestMergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);
  const mergeTargetThreadId = resolveMergeBackTargetThreadId(projection);
  const relationshipRows = orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, props.threadId),
    currentThreadId: props.threadId,
    mergeTargetThreadId,
  })
    // The graph rebuilds missing parents from lineage, so filter the rows it returns.
    .filter((row) => !isHiddenRelation(row.threadId) && !isHiddenUnloadedRelation(row))
    .map((row) => {
      const agent =
        row.edge.kind === "subagent" && !isParentThreadRelationship(row.edge, props.threadId)
          ? subagentsByThreadId.get(row.threadId)
          : undefined;
      const workflowGroup = agent === undefined ? undefined : workflowGroupsById.get(agent.id);
      return workflowGroup === undefined
        ? row
        : { ...row, edge: { ...row.edge, status: workflowGroup.workflow.status } };
    });
  const canMerge = mergeTargetThreadId !== null && latestMergeBackRun !== null;
  const unlistedThreadIds = relationshipRows
    .filter(
      ({ threadId, edge }) =>
        !relationshipShells.some((thread) => thread.id === threadId) &&
        (edge.kind !== "subagent" || !subagentsByThreadId.get(threadId)?.title),
    )
    .map(({ threadId }) => threadId);
  const threadTitles = useEnvironmentQuery(
    unlistedThreadIds.length === 0
      ? null
      : orchestrationEnvironment.threadTitles({
          environmentId: props.environmentId,
          input: { threadIds: unlistedThreadIds },
        }),
  );
  const resolvedThreadTitles = threadTitles.data ?? {};
  // Omitted and archived threads remain reachable; only a settled lookup proves one is gone.
  const visibleRelationships = relationshipRows.filter(
    ({ threadId, edge }) =>
      edge.kind === "subagent" ||
      !unlistedThreadIds.includes(threadId) ||
      !threadTitles.isSuccess ||
      threadTitles.isPending ||
      Object.hasOwn(resolvedThreadTitles, threadId),
  );
  const canDetach = projection ? canDetachThreadProviderSession(projection) : false;

  const {
    related = [],
    active = [],
    previous = [],
    sideChats = [],
  } = groupBy(visibleRelationships, ({ threadId, edge }) => {
    const isParent = isParentThreadRelationship(edge, props.threadId);
    if (!isParent && graph.nodes.get(threadId)?.thread?.lineage.sideChat === true)
      return "sideChats";
    if (edge.kind !== "subagent" || isParent) return "related";
    return isFinishedAgentStatus(edge.status) ? "previous" : "active";
  });
  const liveShellIds = new Set(relationshipShells.map((thread) => thread.id));
  const hasOmittedAppOwnedChild = (rows: ReadonlyArray<ThreadRelationshipWalkRow>) =>
    rows.some(({ threadId, edge }) => {
      if (edge.kind !== "subagent" || isParentThreadRelationship(edge, props.threadId)) {
        return false;
      }
      const subagent = subagentsByThreadId.get(threadId);
      return subagent?.origin === "app_owned" && !liveShellIds.has(threadId);
    });
  // Idle children are omitted from the shell. Load the family once an omitted child row is visible
  // (typically when Previous agents is expanded).
  const family = useEnvironmentQuery(
    (props.showLineage ?? true) &&
      (hasOmittedAppOwnedChild(active) || (previousExpanded && hasOmittedAppOwnedChild(previous)))
      ? orchestrationEnvironment.threadFamily({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );
  const familyShellById = new Map(
    (family.data?.threads ?? []).map((thread) => [thread.id, thread]),
  );
  const reopened = useReopenedRemoteTasks(ref);
  const { remoteActive = [], remotePrevious = [] } = groupBy(
    (projection?.subagents ?? [])
      .filter((agent): agent is RemoteSubagent => agent.remoteChild !== undefined)
      // A reopened task runs again; its recorded times belong to the earlier run.
      .map((remote) => ({
        remote: reopened.has(remote.id)
          ? { ...remote, status: "running" as const, startedAt: null }
          : remote,
      })),
    ({ remote }) => (isFinishedAgentStatus(remote.status) ? "remotePrevious" : "remoteActive"),
  );
  const groups: ReadonlyArray<{
    id: string;
    label: string | null;
    rows: ReadonlyArray<LineageRow>;
    expanded?: boolean;
  }> = [
    { id: "related", label: null, rows: related },
    { id: "active", label: null, rows: [...active, ...remoteActive] },
    {
      id: "previous",
      label: gt`Previous agents`,
      rows: [...previous, ...remotePrevious],
      expanded: previousExpanded,
    },
  ];
  const unlinkedRunningCount =
    projection?.subagents.filter(
      (agent) =>
        agent.remoteChild === undefined &&
        agent.childThreadId === null &&
        agent.status === "running",
    ).length ?? 0;

  // Idle children can be omitted from the shell; opening one loads its own detail.
  // A child opens as a ghost tab beside this thread's tab; the parent opens as any thread does.
  const openThread = (threadId: ThreadId) => {
    const routeRef = resolveThreadOpenRoute(
      scopeThreadRef(props.environmentId, threadId),
      graph.nodes.get(threadId)?.thread ?? null,
    );
    if (routeRef.threadId === ref.threadId) return;
    const open = () =>
      navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(routeRef),
      });
    const isParent = relationshipRows.some(
      (row) => row.threadId === threadId && isParentThreadRelationship(row.edge, props.threadId),
    );
    // A side chat routes to its parent's tab instead of a ghost of its own.
    void (isParent || routeRef.threadId !== threadId
      ? open()
      : runInNewLayoutTab(open, { ghostOf: ref }));
  };

  // A subagent or side chat of this thread opens beside it or in its place, as the click asks.
  const openSideThreadRow = (threadId: ThreadId, intent: SideThreadOpenIntent) => {
    openSideThread({
      threadRef: scopeThreadRef(props.environmentId, threadId),
      panelRef: ref,
      intent,
      navigate: (threadRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }),
    });
  };

  const merge = async () => {
    if (!latestMergeBackRun || mergeTargetThreadId === null || busyAction !== null) return;
    if (mergeErrorToastId.current !== null) {
      toastManager.close(mergeErrorToastId.current);
      mergeErrorToastId.current = null;
    }
    setBusyAction("merge");
    const result = await mergeBack({
      environmentId: props.environmentId,
      input: {
        sourceThreadId: props.threadId,
        targetThreadId: mergeTargetThreadId,
        runId: latestMergeBackRun.id,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      mergeErrorToastId.current = toastManager.add({
        type: "error",
        title: gt`Could not merge back`,
      });
      return;
    }
    openThread(mergeTargetThreadId);
  };

  const detach = async () => {
    if (!canDetach || busyAction !== null) return;
    if (detachErrorToastId.current !== null) {
      toastManager.close(detachErrorToastId.current);
      detachErrorToastId.current = null;
    }
    setBusyAction("detach");
    const result = await stopSession({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      detachErrorToastId.current = toastManager.add({
        type: "error",
        title: gt`Could not disconnect agent session`,
      });
    }
  };

  const stopSubagent = async (
    childThreadId: ThreadId,
    agent: Pick<OrchestrationV2Subagent, "id" | "threadId">,
  ) => {
    if (stoppingId !== null) return;
    setStoppingId(childThreadId);
    const result = await interruptTurn({
      environmentId: props.environmentId,
      input: { threadId: agent.threadId, subagentId: agent.id },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not stop subagent` });
    }
  };

  const stopWorkflow = async (subagentId: string) => {
    if (stoppingId !== null) return;
    setStoppingId(subagentId);
    const result = await stopWorkflowCommand({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, subagentId: NodeId.make(subagentId) },
    });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not stop workflow` });
    }
  };

  const parentTitle =
    mergeTargetThreadId === null
      ? null
      : isHiddenRelation(mergeTargetThreadId)
        ? null
        : (graph.nodes.get(mergeTargetThreadId)?.thread?.title ?? null);

  return {
    ref,
    parentRef,
    parentNativeStatus,
    graph,
    projects,
    providers,
    providerEntries,
    providersByEnvironment,
    subagentsByThreadId,
    resolvedThreadTitles,
    currentThread,
    currentProject,
    groups,
    // Running side chats first, so a shortened list never hides them; newest first otherwise.
    sideChats: [
      ...sideChats.filter(({ edge }) => edge.status === "running"),
      ...sideChats.filter(({ edge }) => edge.status !== "running"),
    ],
    unlinkedRunningCount,
    mergeTargetThreadId,
    latestMergeBackRun,
    canMerge,
    canDetach,
    busyAction,
    parentTitle,
    openThread,
    openSideThreadRow,
    trigger,
    merge,
    detach,
    stoppingId,
    workflowGroupsById,
    canOperateWorkflow,
    stopWorkflow,
    stopSubagent,
    liveShellIds,
    familyShellById,
    threadScopeKey,
    setExpandedPreviousKey,
  };
}

function lineageModelLabel(model: string, providerEntry: ProviderInstanceEntry | undefined) {
  const selectedModel = providerEntry?.models.find((entry) => entry.slug === model);
  return selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : formatModelSlugName(model);
}

export function ThreadRelationshipsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly showLineage?: boolean;
  readonly showSideChats?: boolean;
}) {
  const {
    ref,
    parentRef,
    parentNativeStatus,
    graph,
    projects,
    providers,
    providerEntries,
    providersByEnvironment,
    subagentsByThreadId,
    resolvedThreadTitles,
    currentThread,
    currentProject,
    groups,
    sideChats,
    unlinkedRunningCount,
    mergeTargetThreadId,
    latestMergeBackRun,
    canMerge,
    canDetach,
    busyAction,
    parentTitle,
    openThread,
    openSideThreadRow,
    trigger,
    merge,
    detach,
    stoppingId,
    workflowGroupsById,
    canOperateWorkflow,
    stopWorkflow,
    stopSubagent,
    liveShellIds,
    familyShellById,
    threadScopeKey,
    setExpandedPreviousKey,
  } = useThreadLineage(props);
  const gt = useGT();
  const m = useMessages();

  const delegatedFrom = currentThread?.delegatedFrom;

  // The card lists this thread's relatives, never the thread itself, and stays hidden with none.
  const hasRelatives =
    delegatedFrom !== undefined ||
    groups.some((group) => group.rows.length > 0) ||
    unlinkedRunningCount > 0;
  const lineageVisible = (props.showLineage ?? true) && currentThread !== undefined && hasRelatives;
  const sideChatsVisible = (props.showSideChats ?? true) && sideChats.length > 0;
  const runningSideChats = sideChats.filter(({ edge }) => edge.status === "running").length;

  if (!lineageVisible && !sideChatsVisible) {
    return null;
  }

  const renderRelationshipRow = ({ threadId, edge }: ThreadRelationshipWalkRow) => {
    const node = graph.nodes.get(threadId);
    // The family read is fresher than an archived snapshot's copy of an omitted child.
    const childThread =
      (liveShellIds.has(threadId) ? node?.thread : familyShellById.get(threadId)) ??
      node?.thread ??
      null;
    const isSubagent = edge.kind === "subagent";
    const isMergeTarget = threadId === mergeTargetThreadId;
    const isParent = isParentThreadRelationship(edge, props.threadId);
    const rowStatus =
      (isParent && threadId === parentRef?.threadId
        ? (node?.thread?.activityRunStatus ?? parentNativeStatus)
        : undefined) ?? threadRelationshipRowStatus(graph, { threadId, edge });
    const RelationshipIcon = isParent
      ? CornerLeftUpIcon
      : isSubagent
        ? BotIcon
        : node?.thread?.lineage.sideChat === true
          ? MessagesSquareIcon
          : GitForkIcon;

    const projectedAgent = isSubagent && !isParent ? subagentsByThreadId.get(threadId) : undefined;
    const workflowGroup =
      projectedAgent === undefined ? undefined : workflowGroupsById.get(projectedAgent.id);
    const agent = workflowGroup ? projectedAgent : currentSubagent(projectedAgent, childThread);
    const failed = rowStatus === "failed" || rowStatus === "error";
    // A child agent shows its state; parents, forks and transfers are named on the second line.
    const childAgent = isSubagent && !isParent;
    const running = childAgent && (rowStatus === "running" || rowStatus === "in_progress");
    const childFailed = childAgent && failed;
    const canStop =
      agent &&
      (agent.origin === "app_owned" ||
        (agent.origin === "provider_native" &&
          agent.driver === "claudeAgent" &&
          agent.runId != null &&
          agent.nativeTaskRef?.strength === "strong" &&
          agent.nativeTaskRef.nativeId !== null &&
          ["pending", "running", "waiting"].includes(agent.nativeStatus))) &&
      agent.startedAt &&
      ["pending", "running", "waiting"].includes(agent.status);
    const threadTitle = relationshipThreadTitle({
      title:
        workflowGroup?.workflow.workflowName ??
        // Fresher than an archived snapshot's copy.
        (Object.hasOwn(resolvedThreadTitles, threadId)
          ? resolvedThreadTitles[threadId]
          : undefined) ??
        childThread?.title ??
        agent?.title ??
        threadId,
      isSubagent,
    });
    const childSelection = agent?.origin === "app_owned" ? childThread?.modelSelection : undefined;
    const providerInstanceId =
      childSelection?.instanceId ?? agent?.providerInstanceId ?? childThread?.providerInstanceId;
    const provider = providers?.find((entry) => entry.instanceId === providerInstanceId);
    const providerDriver = provider?.driver ?? agent?.driver;
    const providerEntry = providerEntries.find((entry) => entry.instanceId === providerInstanceId);
    const canStopWorkflow =
      canOperateWorkflow &&
      workflowGroup?.workflow.status === "running" &&
      agent?.origin === "provider_native" &&
      providerDriver === "claudeAgent";
    const trailingVisibilityClass = (workflowGroup ? canStopWorkflow : canStop)
      ? "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0"
      : "";
    const project = projects.find((project) => project.id === childThread?.projectId);
    const isSideChat = node?.thread?.lineage.sideChat === true && !isParent;
    const relationship = isSideChat ? gt`Side chat` : relationshipLabel(edge, props.threadId, m);
    const hint = relationshipHint(edge, props.threadId, isSideChat, m);
    const openProps =
      isSideChat || (isSubagent && !isParent)
        ? trigger((intent) => openSideThreadRow(threadId, intent))
        : { onClick: () => openThread(threadId) };
    const RelationshipPopup = agent ? ThreadHoverCardPopup : TooltipPopup;
    const relationshipTooltip = agent ? (
      <LineageSubagentTooltip
        childRef={scopeThreadRef(props.environmentId, threadId)}
        title={threadTitle}
        model={agent.model}
        providerInstanceId={agent.providerInstanceId}
        origin={agent.origin}
        modelSelection={agent.modelSelection}
        providers={providers}
        driver={providerDriver}
        elapsed={<AgentElapsed agent={agent} />}
        status={agent.status}
        result={agent.result}
        progress={agent.progress}
        parentThread={currentThread ?? undefined}
        childThread={childThread ?? undefined}
        parentProject={currentProject}
        childProject={project}
      />
    ) : (
      <LineageTooltipContent
        title={threadTitle}
        hint={
          <>
            <span className="block">{hint}</span>
            <span className="block">{threadRelationshipStatusLabel(rowStatus, m)}</span>
          </>
        }
      />
    );
    const relationshipSelection = node?.thread?.modelSelection ?? agent?.modelSelection;
    const savedModel = relationshipSelection?.model ?? agent?.model;
    const relationshipModel = provider
      ? (resolveSelectableModel(provider.driver, savedModel, provider.models) ?? savedModel)
      : savedModel;
    const relationshipEffort = relationshipModel
      ? formatSubagentEffort({
          modelSlug: relationshipModel,
          modelSelection: relationshipSelection,
          provider,
        })
      : null;
    const relationshipContent = (
      <>
        {providerDriver ? (
          <ProviderInstanceIcon
            driverKind={providerDriver}
            displayName={providerEntry?.displayName ?? provider?.displayName ?? providerDriver}
            accentColor={providerEntry?.accentColor}
            acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
            acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl ?? provider?.iconUrl}
            showBadge={
              providerEntry !== undefined && shouldShowInstanceBadge(providerEntry, providerEntries)
            }
            size="compact"
            iconClassName="size-4"
            className="z-auto"
          />
        ) : (
          <RelationshipIcon className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-label leading-4">{threadTitle}</span>
            {childFailed || running ? (
              <span className={`${THREAD_DETAILS_PANEL_META_CLASS} ${trailingVisibilityClass}`}>
                {childFailed ? (
                  <span className="text-destructive-foreground">
                    <T context="agent status">Failed</T>
                  </span>
                ) : (
                  <Spinner
                    size="xs"
                    tone="muted"
                    aria-label={gt({ context: "agent status" })`Running`}
                  />
                )}
              </span>
            ) : null}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap text-caption leading-4 text-muted-foreground">
            {childAgent ? null : <span className="shrink-0">{relationship}</span>}
            {relationshipModel ? (
              <span className="min-w-0 truncate">
                {lineageModelLabel(relationshipModel, providerEntry)}
              </span>
            ) : null}
            {relationshipEffort ? <span className="shrink-0">{relationshipEffort}</span> : null}
            {childAgent && !failed ? (
              <span className={`${THREAD_DETAILS_PANEL_META_CLASS} ${trailingVisibilityClass}`}>
                {agent && deriveSubagentElapsedMs(agent, 0) !== null ? (
                  <AgentElapsed agent={agent} compact />
                ) : running ? null : (
                  threadRelationshipStatusLabel(rowStatus, m)
                )}
              </span>
            ) : null}
          </span>
        </span>
      </>
    );
    // A workflow pairs its menu row with a disclosure; other rows render directly.
    const relationshipLink = (
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              size="sm"
              variant="ghost"
              part="row"
              className={THREAD_LINEAGE_ROW_CLASS}
              aria-label={`${threadTitle} ${threadRelationshipStatusLabel(rowStatus, m)}`}
              {...openProps}
            />
          }
        >
          {relationshipContent}
        </TooltipTrigger>
        <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
      </Tooltip>
    );
    if (workflowGroup && agent) {
      return (
        <ThreadLineageWorkflowRow
          key={threadId}
          group={workflowGroup}
          providerInstanceId={agent.providerInstanceId}
          provider={provider}
          providers={providers}
          providerEntries={providerEntries}
          driver={providerDriver}
          onOpenThread={(memberThreadId, intent) =>
            openSideThreadRow(memberThreadId as ThreadId, intent)
          }
          onStop={canStopWorkflow ? () => void stopWorkflow(agent.id) : undefined}
          stopping={stoppingId === agent.id}
          stopDisabled={stoppingId !== null}
          header={relationshipLink}
        />
      );
    }
    return (
      <li key={threadId} className="group relative flex items-center">
        {isMergeTarget ? (
          <div className={THREAD_DETAILS_PANEL_ACTION_GROUP_CLASS}>
            <Tooltip>
              <TooltipTrigger
                delay={200}
                render={
                  <ThreadDetailsControl
                    size="sm"
                    variant="ghost"
                    className={THREAD_LINEAGE_ROW_CLASS}
                    aria-label={`${threadTitle} ${threadRelationshipStatusLabel(rowStatus, m)}`}
                    onClick={() => openThread(threadId)}
                  />
                }
              >
                {relationshipContent}
              </TooltipTrigger>
              <RelationshipPopup side="left">{relationshipTooltip}</RelationshipPopup>
            </Tooltip>
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="sm"
                  variant="ghost"
                  part="icon"
                  aria-label={
                    parentTitle
                      ? gt`Merge back to ${{ parentTitle }}`
                      : gt`Merge back to source conversation`
                  }
                  aria-disabled={!canMerge || busyAction !== null || undefined}
                  onClick={() => void merge()}
                >
                  {busyAction === "merge" ? (
                    <Spinner size="xs" />
                  ) : (
                    <PullRequestGlyph.merged className="size-3" />
                  )}
                </ThreadDetailsControl>
              }
              label={
                latestMergeBackRun === null
                  ? gt`Complete a run in this fork before merging it back`
                  : parentTitle
                    ? gt`Merge this conversation back into ${{ parentTitle }}`
                    : gt`Merge this conversation back into its source`
              }
              side="left"
            />
            <span className="shrink-0 border border-transparent ps-1 pe-2.5 text-caption text-muted-foreground">
              {threadRelationshipStatusLabel(rowStatus, m)}
            </span>
          </div>
        ) : (
          relationshipLink
        )}
        {canStop && agent ? (
          <div className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  tone="destructive"
                  aria-label={gt`Stop subagent ${{ threadTitle }}`}
                  disabled={stoppingId !== null}
                  onClick={() => void stopSubagent(threadId, agent)}
                />
              }
              label={
                <>
                  <T>Stop subagent</T>
                </>
              }
              side="left"
            >
              {stoppingId === threadId ? (
                <Spinner aria-hidden size="xs" />
              ) : (
                <SquareIcon aria-hidden className="size-3 fill-current" />
              )}
            </SharedTooltipTrigger>
          </div>
        ) : null}
      </li>
    );
  };
  const renderLineageRow = (row: LineageRow) =>
    "remote" in row ? (
      <RemoteSubagentRow
        key={row.remote.id}
        agent={row.remote}
        parentRef={ref}
        // Its provider instance belongs to the environment it runs in.
        provider={providersByEnvironment
          .get(row.remote.remoteChild.environmentId)
          ?.find((entry) => entry.instanceId === row.remote.providerInstanceId)}
        anyInstanceBadge={hasInstanceBadge(providerEntries)}
      />
    ) : (
      renderRelationshipRow(row)
    );

  return (
    <TooltipProvider>
      {lineageVisible ? (
        <ThreadDetailsSection
          title={gt({ context: "thread details section: parent and child agents" })`Lineage`}
          summary={
            unlinkedRunningCount +
              (groups.find((group) => group.id === "active")?.rows.length ?? 0) >
            0
              ? gt({ context: "running agents" })`${{
                  count:
                    unlinkedRunningCount +
                    (groups.find((group) => group.id === "active")?.rows.length ?? 0),
                }} running`
              : undefined
          }
          action={
            canDetach ? (
              <Menu>
                <MenuTrigger
                  render={<ThreadDetailsControl part="icon" aria-label={gt`Lineage actions`} />}
                >
                  <EllipsisIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem disabled={busyAction !== null} onClick={() => void detach()}>
                    <UnplugIcon />
                    <MenuItemLabel>
                      <T>Disconnect agent session</T>
                    </MenuItemLabel>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : undefined
          }
          squeeze={{
            id: "lineage",
            active:
              unlinkedRunningCount +
                (groups.find((group) => group.id === "active")?.rows.length ?? 0) >
              0,
            count: groups.reduce((sum, group) => sum + group.rows.length, 0),
          }}
          data-thread-relationships-panel
        >
          {delegatedFrom === undefined ? null : (
            <ThreadLineageRowList
              hiddenCount={0}
              onShowMore={() => {}}
              rows={[
                <DelegatedFromRow
                  key="delegated-from"
                  delegatedFrom={delegatedFrom}
                  fallbackLabel={currentThread?.linkOrigin?.label}
                  anyInstanceBadge={hasInstanceBadge(providerEntries)}
                />,
              ]}
            />
          )}
          {groups
            .filter((group) => group.id !== "previous")
            .map((group) => (
              <ThreadLineageGroup
                key={`${threadScopeKey}:${group.id}`}
                threadKey={threadScopeKey}
                {...group}
              >
                {(visibleRows) => visibleRows.map((row) => renderLineageRow(row))}
              </ThreadLineageGroup>
            ))}
          {groups
            .filter((group) => group.id === "previous" && group.rows.length > 0)
            .map((group) => (
              <div key={`${threadScopeKey}:${group.id}`} className="not-first:mt-1.5">
                <ThreadLineageGroup
                  threadKey={threadScopeKey}
                  {...group}
                  onExpandedChange={(expanded) =>
                    setExpandedPreviousKey(expanded ? threadScopeKey : null)
                  }
                >
                  {(visibleRows) => visibleRows.map((row) => renderLineageRow(row))}
                </ThreadLineageGroup>
              </div>
            ))}
          {unlinkedRunningCount > 0 ? (
            <div className="flex items-center gap-2 px-2 py-1 text-caption text-muted-foreground">
              <Spinner size="xs" tone="muted" />
              {gt`${plural(
                { count: unlinkedRunningCount },
                {
                  one: part`${{ count: unlinkedRunningCount }} running agent preparing threads`,
                  other: part`${{ count: unlinkedRunningCount }} running agents preparing threads`,
                },
              )}`}
            </div>
          ) : null}
        </ThreadDetailsSection>
      ) : null}
      {sideChatsVisible ? (
        <ThreadDetailsSection
          title={gt`Side chats`}
          summary={
            runningSideChats > 0
              ? gt({ context: "running side chats" })`${{ count: runningSideChats }} running`
              : undefined
          }
          squeeze={{ id: "side-chats", active: runningSideChats > 0, count: sideChats.length }}
          data-thread-side-chats-panel
        >
          <ThreadLineageGroup
            key={`${scopedThreadKey(ref)}:side-chats`}
            id="side-chats"
            threadKey={threadScopeKey}
            label={null}
            rows={sideChats}
            active={runningSideChats > 0}
          >
            {(visibleRows) => visibleRows.map(renderRelationshipRow)}
          </ThreadLineageGroup>
        </ThreadDetailsSection>
      ) : null}
    </TooltipProvider>
  );
}
