import styles from "./hive.module.css";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FilterIcon,
  GitBranchIcon,
  HexagonIcon,
  LayoutGridIcon,
  Loader2Icon,
  Maximize2Icon,
  MessageSquareIcon,
  MinusIcon,
  NetworkIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RadioIcon,
  SearchIcon,
  ShieldIcon,
  SkipBackIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { environmentThreadDetails } from "../../state/threads";
import {
  useHiddenThreadKeys,
  useQuietThreadProjection,
  useThreadRelationshipShells,
} from "../../state/entities";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  continuationChainRunIds,
  latestContinuationRun,
} from "@t3tools/shared/orchestrationV2ManualContinuation";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useTurnItemDetail } from "../../state/queries";
import { openSideThread } from "../../lib/sideChatPane";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { Bee, BeeAvatarTile, HiveComb } from "./HiveComb";
import {
  buildSwarmOverviewModel,
  extractSwarmPlan,
  hiveEvents,
  hiveFrame,
  hiveTarget,
  hiveTeamRows,
  isNativeSwarmMember,
  isSettledStatus,
  isWorkingStatus,
  normalizeMemberHandle,
  swarmGroups,
  swarmRunSummary,
  verifier,
  workerHiveEvents,
  type HiveBoardPost,
  type HiveEvent,
  type HiveGroup,
  type HiveMemberSnapshot,
  type HiveReplay,
  type SwarmPlan,
} from "./swarmHiveModel";

type OpenWorker = (id: ThreadId, intent: SideThreadOpenIntent) => void;
type SwarmTab = "overview" | "board" | "members" | "graph";
type GraphMode = "hive" | "mentions";

interface HiveProps {
  environmentId: EnvironmentId;
  parentThreadId: ThreadId;
  parentItems: ThreadStructure["turnItems"];
  fallbackTitle?: string;
  onOpenWorker: OpenWorker;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

function renderInlineMentions(text: string) {
  const parts = text.split(/(@[\w-]+)/g);
  let offset = 0;
  return parts.map((part) => {
    const start = offset;
    offset += part.length;
    return part.startsWith("@") && part.length > 1 ? (
      <span
        key={`${start}:${part}`}
        className="inline-block rounded bg-muted px-1 py-0.5 font-mono text-2xs font-medium text-foreground"
      >
        {part}
      </span>
    ) : (
      part
    );
  });
}

function useHiveTasks(threadRef: ScopedThreadRef, requestRunId?: RunId) {
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const hidden = useHiddenThreadKeys();
  const chainRunIds =
    requestRunId && projection ? continuationChainRunIds(requestRunId, projection.runs) : undefined;
  const visibleTasks = (projection?.subagents ?? []).filter(
    (agent) =>
      (!chainRunIds || (agent.runId !== null && chainRunIds.has(agent.runId))) &&
      (!agent.childThreadId ||
        !hidden.has(threadKey(scopeThreadRef(threadRef.environmentId, agent.childThreadId)))),
  );
  return { projection, visibleTasks, chainRunIds };
}

export function SwarmRequestStatus({
  threadRef,
  runId,
}: {
  threadRef: ScopedThreadRef;
  runId: RunId;
}) {
  const gt = useGT();
  const m = useMessages();
  const { projection, visibleTasks, chainRunIds } = useHiveTasks(threadRef, runId);
  const run = projection ? latestContinuationRun(runId, projection.runs) : undefined;
  const { counts, latest } = swarmRunSummary(visibleTasks, chainRunIds ?? runId);
  const detail = latest?.progress?.trim() || latest?.title?.trim() || latest?.workerRole;
  const empty =
    run?.status === "running" || run?.status === "waiting"
      ? gt`No helpers started yet.`
      : run?.status === "preparing" || run?.status === "queued" || run?.status === "starting"
        ? gt`Waiting for the lead.`
        : gt`No helper tasks recorded for this turn.`;
  return (
    <div
      data-swarm-request=""
      className="mt-2 flex min-w-0 items-start gap-2 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs"
    >
      <NetworkIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1" role="status" aria-live="polite">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 tabular-nums">
          <b className="font-semibold">{gt`Swarm`}</b>
          {Array.from(counts, ([status, n]) => (
            <span
              key={status}
              className={cn(
                status === "failed"
                  ? "text-destructive"
                  : status === "running"
                    ? "text-primary"
                    : "text-muted-foreground",
              )}
            >
              {n} {threadRelationshipStatusLabel(status, m)}
            </span>
          ))}
          <span
            className={cn(
              run?.status === "failed"
                ? "text-destructive"
                : run?.status === "running" ||
                    run?.status === "starting" ||
                    run?.status === "preparing"
                  ? "text-primary"
                  : "text-muted-foreground",
            )}
          >
            {gt`Lead`}: {threadRelationshipStatusLabel(run?.status ?? null, m)}
          </span>
        </div>
        {detail ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <p dir="auto" className="mt-1 truncate text-muted-foreground">
                  {detail}
                </p>
              }
            />
            <TooltipPopup>{detail}</TooltipPopup>
          </Tooltip>
        ) : (
          !counts.size && (
            <p className="mt-1 text-muted-foreground">
              {projection ? empty : gt`Loading timeline`}
            </p>
          )
        )}
      </div>
      <SwarmHive threadRef={threadRef} requestRunId={runId} />
    </div>
  );
}

export function SwarmHive(props: {
  requestRunId?: RunId;
  threadRef: ScopedThreadRef | null;
  onFocusComposer?: () => void;
  openRef?: Ref<() => void>;
  onPrepareSwarm?: (() => boolean) | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const prepared = useRef(false);
  useImperativeHandle(props.openRef, () => () => setOpen(true), []);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button type="button" size="xs" variant="ghost-muted" />}>
        <HexagonIcon aria-hidden /> {gt`Hive`}
        {props.requestRunId && <ChevronRightIcon aria-hidden />}
      </DialogTrigger>
      <DialogPopup
        className="max-w-3xl"
        finalFocus={() => {
          if (!prepared.current) return true;
          prepared.current = false;
          props.onFocusComposer?.();
          return false;
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <Bee crown size="sm" />
              <span>{gt`Swarm`}</span>
            </span>
          </DialogTitle>
        </DialogHeader>
        {open && (
          <DialogPanel>
            <div className="space-y-4">
              {props.threadRef ? (
                <ThreadHive
                  requestRunId={props.requestRunId}
                  threadRef={props.threadRef}
                  onClose={() => setOpen(false)}
                />
              ) : (
                <IdleHive />
              )}
              {props.onPrepareSwarm && (
                <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (!props.onPrepareSwarm?.()) return;
                      prepared.current = true;
                      setOpen(false);
                    }}
                  >
                    <PlayIcon />
                    <T>Start</T> /swarm
                  </Button>
                  <span className="text-xs text-muted-foreground">{gt`Ask the agent to use a swarm or T3 delegates`}</span>
                </div>
              )}
            </div>
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function IdleHive() {
  const gt = useGT();
  return (
    <div className="flex flex-col items-center gap-2 py-6 text-sm text-muted-foreground">
      <Bee crown size="lg" />
      {gt`No agents yet`}
    </div>
  );
}

function ThreadHive({
  threadRef,
  onClose,
  requestRunId,
}: {
  threadRef: ScopedThreadRef;
  onClose: () => void;
  requestRunId: RunId | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { projection, visibleTasks } = useHiveTasks(threadRef, requestRunId);
  const shells = useThreadRelationshipShells(threadRef);
  const [activeGroupKey, setActiveGroupKey] = useState<string | null>(null);

  const agents = visibleTasks.filter((agent) => agent.childThreadId);
  const titles = new Map(shells.map((shell) => [shell.id, shell.title]));
  const missing = agents.flatMap((agent) =>
    !isNativeSwarmMember(agent) && agent.childThreadId && !titles.has(agent.childThreadId)
      ? [agent.childThreadId]
      : [],
  );
  const lookup = useEnvironmentQuery(
    missing.length
      ? orchestrationEnvironment.threadTitles({
          environmentId: threadRef.environmentId,
          input: { threadIds: missing },
        })
      : null,
  );
  const groups = swarmGroups(agents);
  const delegates = workerHiveEvents(
    agents,
    (id) => titles.get(id) ?? lookup.data?.[id],
    gt`Agent`,
  );
  const openWorker: OpenWorker = (id, intent) => {
    onClose();
    openSideThread({
      threadRef: scopeThreadRef(threadRef.environmentId, id),
      panelRef: threadRef,
      intent,
      navigate: (ref) =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    });
  };
  if (!projection) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        <T>Loading timeline</T>
      </p>
    );
  }

  const groupEntries = [...groups.entries()];
  const hasDelegates = delegates.length > 0;
  const latestUser = projection.turnItems.findLast(
    (item) => item.type === "user_message" && !item.senderThreadId && !item.idleCompaction,
  );
  const requests = projection.turnItems.flatMap((item) =>
    item.type === "user_message" &&
    item.context?.team &&
    item.runId &&
    (!requestRunId || continuationChainRunIds(item.runId, projection.runs).has(requestRunId))
      ? [{ team: item.context.team, runId: item.runId, ordinal: item.ordinal }]
      : [],
  );
  const choices = [
    ...requests.reverse().map((request) => ({
      key: `team:${request.runId}:${request.ordinal}`,
      label: `${request.team.mode === "compare" ? gt`Compare` : gt`Team`} · #${request.ordinal}`,
      kind: "team" as const,
      request,
    })),
    ...groupEntries.map(([id, group], index) => {
      const extracted = extractSwarmPlan(projection.turnItems, group[0]?.swarm.coordinator);
      return {
        key: `swarm:${id}`,
        label: extracted.title ?? group[0]?.swarm.members[0]?.name ?? `${gt`Swarm`} ${index + 1}`,
        kind: "native" as const,
        group,
      };
    }),
    ...(hasDelegates
      ? [{ key: "delegates", label: gt`Delegates`, kind: "delegates" as const }]
      : []),
  ];

  // A team is a run-scoped view. The original timelines remain separate for replay.
  const targetRunId = requestRunId ?? latestUser?.runId;
  const current = choices.find(
    (choice) =>
      choice.kind === "team" &&
      targetRunId != null &&
      continuationChainRunIds(choice.request.runId, projection.runs).has(targetRunId),
  );
  const resolvedKey =
    activeGroupKey && choices.some((c) => c.key === activeGroupKey)
      ? activeGroupKey
      : (current ?? choices.find((choice) => choice.kind !== "team") ?? choices[0])?.key;
  const activeChoice = choices.find((c) => c.key === resolvedKey) ?? null;

  if (!activeChoice) {
    return <IdleHive />;
  }

  return (
    <div className="space-y-3">
      {choices.length > 1 && (
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={gt`Swarm sessions`}
        >
          {choices.map((choice) => (
            <button
              key={choice.key}
              type="button"
              aria-pressed={choice.key === activeChoice.key}
              onClick={() => setActiveGroupKey(choice.key)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                choice.key === activeChoice.key
                  ? "border-primary/40 bg-primary/10 text-foreground"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}
            >
              <HexagonIcon className="size-3" aria-hidden="true" />
              <span className="max-w-48 truncate">{choice.label}</span>
            </button>
          ))}
        </div>
      )}

      {activeChoice.kind === "team" ? (
        <TeamSession
          key={activeChoice.key}
          environmentId={threadRef.environmentId}
          request={activeChoice.request}
          projection={projection}
          tasks={visibleTasks}
          onOpenWorker={openWorker}
        />
      ) : activeChoice.kind === "native" ? (
        <HiveContent
          environmentId={threadRef.environmentId}
          parentThreadId={threadRef.threadId}
          parentItems={projection.turnItems}
          group={activeChoice.group}
          fallbackTitle={activeChoice.label}
          onOpenWorker={openWorker}
        />
      ) : (
        <HiveTimeline live={delegates} title={gt`Delegates`} onOpenWorker={openWorker} />
      )}
    </div>
  );
}

type TeamRow = ReturnType<typeof hiveTeamRows>["observed"][number];

function TeamSession({
  request,
  projection,
  tasks,
  environmentId,
  onOpenWorker,
}: {
  request: {
    team: SwarmTeam;
    runId: RunId;
  };
  projection: ThreadStructure;
  tasks: ThreadStructure["subagents"];
  environmentId: EnvironmentId;
  onOpenWorker: OpenWorker;
}) {
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const { team, runId } = request;
  const { observed, missing } = hiveTeamRows(team, runId, projection, tasks);
  const compare = team.mode === "compare";
  const completed = observed.filter(({ task }) => task.status === "completed").length;
  return (
    <section className={styles.console} aria-label={gt`Team activity`}>
      <div className={styles.header}>
        <h2 className={styles.headerTitle}>
          {compare ? gt`Independent results` : gt`Team activity`}
        </h2>
        {observed.length > 0 && (
          <span className="flex items-center gap-2 text-xs tabular-nums">
            <TaskProgressRing done={completed} total={observed.length} />
            {gt`${{ completed }} of ${{ total: observed.length }} completed`}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 px-4 pb-3 text-xs text-muted-foreground">
        <UsersIcon className="size-4" aria-hidden />
        {team.autoSize && <span>{gt`Automatic sizing`} · </span>}
        {gt`${{ count: team.helpers.length }} requested`}
        <span>· {gt`${{ count: observed.length }} observed`}</span>
        {missing.length > 0 && <span>· {gt`${{ count: missing.length }} not observed`}</span>}
      </div>
      {observed.length === 0 && missing.length === 0 && (
        <p className="border-t px-4 py-3 text-sm text-muted-foreground">
          {gt`No helper tasks recorded for this turn.`}
        </p>
      )}
      <div className={cn(styles.teamRows, compare && styles.compareRows)}>
        {observed.map((row) => {
          const { helper, task, worker } = row;
          const child = task.childThreadId;
          const usage = worker?.usage;
          const name = task.title?.trim() || task.workerRole || helper?.role || gt`Agent`;
          const model = worker?.executedModel ?? task.executedModel;
          return (
            <article key={task.id} className={styles.teamRow}>
              <div className="flex flex-wrap items-center gap-2">
                <BeeAvatarTile id={task.id} size="sm" />
                <h3 className="min-w-0 flex-1 text-sm font-semibold">{name}</h3>
                <span className={task.status === "failed" ? "text-destructive" : "text-foreground"}>
                  {threadRelationshipStatusLabel(task.status, m)}
                </span>
                {child && (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    aria-label={gt`Open ${{ name }}`}
                    {...trigger((intent) => onOpenWorker(child, intent))}
                  >
                    <ArrowRightIcon aria-hidden />
                  </Button>
                )}
              </div>
              {helper ? (
                <p>
                  {gt`Requested`}: {helper.role} ·{" "}
                  {helper.target ? hiveTarget(helper.target) : gt`Auto`}
                </p>
              ) : (
                <p>{gt`No matching request ID`}</p>
              )}
              {task.modelSelection && (
                <p>
                  {gt`Selected`}: {hiveTarget(task.modelSelection)}
                </p>
              )}
              <p>
                {gt`Provider`}: {task.providerInstanceId} · {gt`Reported model`}:{" "}
                {model ?? gt`Unknown`}
                {" · "}
                {gt`Effort`}: {worker?.executedEffort ?? gt`Unknown`}
              </p>
              {usage && usage.usageStatus !== "unavailable" ? (
                <p className="tabular-nums">
                  {gt`Tokens`}: {usage.inputTokens?.toLocaleString() ?? gt`Unknown`} {gt`in`} /{" "}
                  {usage.outputTokens?.toLocaleString() ?? gt`Unknown`} {gt`out`}
                  {usage.usageStatus === "partial" && <> · {gt`Partial`}</>}
                </p>
              ) : task.workflow?.totalTokens !== undefined ? (
                <p className="tabular-nums">
                  {gt`Tokens`}: {task.workflow.totalTokens.toLocaleString()}
                </p>
              ) : (
                <p>{gt`Token usage unavailable`}</p>
              )}
              {task.progress?.trim() && (
                <p>
                  {gt`Last update`}: {task.progress}
                </p>
              )}
              <TeamReport row={row} environmentId={environmentId} compare={compare} />
            </article>
          );
        })}
        {missing.map((helper) => (
          <article key={helper.id} className={styles.teamRow}>
            <h3 className="text-sm font-semibold text-foreground">{helper.role}</h3>
            <p>
              {gt`Requested`}: {helper.target ? hiveTarget(helper.target) : gt`Auto`}
            </p>
            {helper.instructions && <p>{helper.instructions}</p>}
            <p>{gt`Not observed in this turn`}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function TeamReport({
  row: { task, item, helper },
  environmentId,
  compare,
}: {
  row: TeamRow;
  environmentId: EnvironmentId;
  compare: boolean;
}) {
  const gt = useGT();
  const [showAssignment, setShowAssignment] = useState(false);
  const [showResult, setShowResult] = useState(compare);
  // The parent already carries the server-selected child report. Read only a
  // compacted item's detail, never subscribe to every child transcript.
  const detail = useTurnItemDetail(
    item && ((showAssignment && task.promptOmitted) || (showResult && task.resultOmitted))
      ? {
          environmentId,
          threadId: task.threadId,
          itemId: item.id,
          revision: turnItemDetailRevision(item),
        }
      : null,
  );
  const full = detail.data?.item;
  const body = full?.type === "subagent" && full.subagentId === task.id ? full : task;
  const result = body.resultOmitted ? null : body.result?.trim();
  return (
    <>
      <details onToggle={(event) => setShowAssignment(event.currentTarget.open)}>
        <summary className="cursor-pointer py-1 text-foreground">{gt`Assignment`}</summary>
        {helper?.instructions && (
          <p>
            {gt`Requested`}: {helper.instructions}
          </p>
        )}
        <p className="whitespace-pre-wrap">
          {gt`Assigned`}: {body.promptOmitted ? gt`Unavailable` : body.prompt.trim() || gt`Unknown`}
        </p>
      </details>
      {(result || body.resultOmitted) && isSettledStatus(task.status) ? (
        <details
          open={showResult}
          onToggle={(event) => setShowResult(event.currentTarget.open)}
          className="text-foreground"
        >
          <summary className="cursor-pointer py-1 font-medium">
            {task.status === "completed" ? gt`Result` : gt`Final update`}
          </summary>
          {showResult && (
            <p className="whitespace-pre-wrap text-sm leading-relaxed">
              {result ?? (detail.isPending ? gt`Loading result` : gt`No result available`)}
            </p>
          )}
        </details>
      ) : compare ? (
        <p>{gt`No result available`}</p>
      ) : null}
      {detail.error != null && <p role="alert">{gt`Could not load task details.`}</p>}
    </>
  );
}

function HiveContent({
  environmentId,
  parentThreadId,
  group,
  parentItems,
  fallbackTitle,
  onOpenWorker,
}: HiveProps & { group: HiveGroup }) {
  const gt = useGT();
  const sources = Atom.make((get) => {
    const children = new Map<ThreadId, ThreadStructure["turnItems"]>();
    const parentHistory = get(
      environmentThreadDetails.historyAtom(scopeThreadRef(environmentId, parentThreadId)),
    );
    let limited =
      parentHistory.hasMoreHistory ||
      !!parentHistory.gaps?.length ||
      group.some((a) => a.swarm.truncated);
    let error: string | null = null;
    for (const a of group) {
      const ref = scopeThreadRef(environmentId, a.childThreadId);
      const child = get(environmentThreadDetails.quietThreadAtom(ref));
      if (child) children.set(a.childThreadId, child.projection.turnItems);
      const history = get(environmentThreadDetails.historyAtom(ref));
      limited =
        limited ||
        history.hasMoreHistory ||
        !!history.gaps?.length ||
        !!child?.projection.turnItems.some((item) => item.deferredWork);
      const threadError = get(environmentThreadDetails.errorAtom(ref));
      error =
        error ??
        (threadError === null
          ? null
          : typeof threadError === "string"
            ? threadError
            : threadError.message);
    }
    return { children, limited, error };
  });
  const { children, limited, error } = useAtomValue(sources);
  const live = hiveEvents(group, parentItems, children);
  const plan = extractSwarmPlan(parentItems, group[0]?.swarm.coordinator);
  return (
    <div className="space-y-2">
      {error ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : (
        children.size < group.length && (
          <p role="status" className="text-xs text-muted-foreground">{gt`Loading timeline`}</p>
        )
      )}
      {(limited || parentItems.some((item) => item.deferredWork)) && (
        <p className="text-xs text-muted-foreground">
          <T>Earlier steps are not shown.</T>
        </p>
      )}
      <HiveTimeline
        live={live}
        plan={plan}
        title={plan.title ?? fallbackTitle}
        onOpenWorker={onOpenWorker}
      />
    </div>
  );
}

/**
 * Circular progress ring for "X of Y tasks done".
 */
function TaskProgressRing({ done, total }: { done: number; total: number }) {
  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const fraction = total > 0 ? Math.min(1, done / total) : 0;
  return (
    <svg viewBox="0 0 22 22" className="size-5 shrink-0 -rotate-90" aria-hidden="true">
      <circle cx="11" cy="11" r={radius} fill="none" stroke="var(--border)" strokeWidth="2.5" />
      <circle
        cx="11"
        cy="11"
        r={radius}
        fill="none"
        stroke="var(--primary)"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - fraction)}
      />
    </svg>
  );
}

/**
 * Curved weighted Mentions graph matching Screenshot 8.
 */
function MentionsGraph({
  members,
  board,
  hideInactive,
  expandAll,
  onOpenWorker,
}: {
  members: readonly HiveMemberSnapshot[];
  board: readonly HiveBoardPost[];
  hideInactive: boolean;
  expandAll: boolean;
  onOpenWorker: OpenWorker;
}) {
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const arrowId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const allArrowId = `${arrowId}-all`;

  const visibleMembers = hideInactive
    ? members.filter((member) => !isSettledStatus(member.status))
    : members;

  // Build weighted directed mention edges
  const edgeMap = new Map<
    string,
    { fromKey: string; toKey: string; count: number; viaAll: boolean }
  >();
  let atAllCount = 0;
  const postedNoMention = new Set<string>();

  for (const post of board) {
    const fromKey = post.from ? normalizeMemberHandle(post.from.name) : "coordinator";
    const mentionsAll = post.mentions.includes("all");
    if (mentionsAll) atAllCount += 1;
    if (post.mentions.length === 0) {
      postedNoMention.add(fromKey);
      continue;
    }
    for (const target of post.mentions) {
      if (target === "all") {
        if (expandAll) {
          for (const member of visibleMembers) {
            const toKey = normalizeMemberHandle(member.name);
            if (toKey === fromKey) continue;
            const key = `${fromKey}->${toKey}:all`;
            const existing = edgeMap.get(key);
            if (existing) existing.count += 1;
            else edgeMap.set(key, { fromKey, toKey, count: 1, viaAll: true });
          }
        }
        continue;
      }
      if (target === fromKey) continue;
      const key = `${fromKey}->${target}:direct`;
      const existing = edgeMap.get(key);
      if (existing) existing.count += 1;
      else edgeMap.set(key, { fromKey, toKey: target, count: 1, viaAll: false });
    }
  }

  // Layout nodes: coordinator at top center, workers in a clean arc below
  const width = 560;
  const height = Math.max(240, visibleMembers.length > 4 ? 320 : 260);
  const coordPos = { x: width / 2, y: 42 };
  const nodePositions = new Map<string, { x: number; y: number }>();
  nodePositions.set("coordinator", coordPos);

  const count = visibleMembers.length;
  visibleMembers.forEach((member, index) => {
    const handle = normalizeMemberHandle(member.name);
    if (count === 1) {
      nodePositions.set(handle, { x: width / 2, y: height - 56 });
    } else {
      // Spread along a shallow downward arc so labels never collide
      const t = count === 1 ? 0.5 : index / (count - 1);
      const angle = Math.PI * (0.14 + t * 0.72);
      const rx = width * 0.37;
      const ry = height * 0.44;
      nodePositions.set(handle, {
        x: width / 2 - Math.cos(angle) * rx,
        y: 88 + Math.sin(angle) * ry,
      });
    }
  });

  const edges = [...edgeMap.values()].filter(
    (edge) => nodePositions.has(edge.fromKey) && nodePositions.has(edge.toKey),
  );

  return (
    <div className="flex flex-col gap-3">
      <div className={cn(styles.field, "overflow-x-auto")}>
        <div className="relative mx-auto" style={{ width: "100%", maxWidth: width, height }}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 size-full overflow-visible"
          >
            <defs>
              <marker
                id={arrowId}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5"
                markerHeight="5"
                orient="auto-start-reverse"
              >
                <path d="M0 0L10 5L0 10z" fill="var(--muted-foreground)" />
              </marker>
              <marker
                id={allArrowId}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5"
                markerHeight="5"
                orient="auto-start-reverse"
              >
                <path d="M0 0L10 5L0 10z" fill="var(--primary)" />
              </marker>
            </defs>

            {edges.map((edge) => {
              const p1 = nodePositions.get(edge.fromKey)!;
              const p2 = nodePositions.get(edge.toKey)!;
              const dx = p2.x - p1.x;
              const dy = p2.y - p1.y;
              const dist = Math.hypot(dx, dy) || 1;
              // Trim endpoints so arrows touch pill edges cleanly
              const startX = p1.x + (dx / dist) * 34;
              const startY = p1.y + (dy / dist) * 20;
              const endX = p2.x - (dx / dist) * 38;
              const endY = p2.y - (dy / dist) * 22;
              const midX = (startX + endX) / 2 - (dy / dist) * 18;
              const midY = (startY + endY) / 2 + (dx / dist) * 18;
              const strokeWidth = Math.min(4.5, 1.4 + edge.count * 0.7);
              return (
                <g key={`${edge.fromKey}-${edge.toKey}-${edge.viaAll ? "all" : "direct"}`}>
                  <path
                    d={`M ${startX} ${startY} Q ${midX} ${midY} ${endX} ${endY}`}
                    fill="none"
                    stroke={edge.viaAll ? "var(--primary)" : "var(--muted-foreground)"}
                    strokeOpacity={edge.viaAll ? 0.65 : 0.55}
                    strokeWidth={strokeWidth}
                    strokeDasharray={edge.viaAll ? "4 4" : undefined}
                    markerEnd={`url(#${edge.viaAll ? allArrowId : arrowId})`}
                  />
                  {edge.count > 0 && (
                    <text
                      x={midX}
                      y={midY - 4}
                      textAnchor="middle"
                      fontSize="11"
                      fill="var(--muted-foreground)"
                      fontWeight="500"
                    >
                      {edge.count}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          {/* Coordinator pill */}
          <div
            className={cn(
              styles.node,
              "absolute inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold",
              postedNoMention.has("coordinator") && "border-dashed",
            )}
            style={{
              left: `${(coordPos.x / width) * 100}%`,
              top: coordPos.y,
            }}
          >
            <Bee crown size="sm" />
            <span
              className="size-2 rounded-full border border-muted-foreground/60"
              aria-hidden="true"
            />
            <span>coordinator</span>
          </div>

          {/* Worker pills */}
          {visibleMembers.map((member) => {
            const h = normalizeMemberHandle(member.name);
            const pos = nodePositions.get(h);
            if (!pos) return null;
            const working = isWorkingStatus(member.status);
            return (
              <Tooltip key={member.id}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      {...trigger((intent) => onOpenWorker(member.threadId, intent))}
                      className={cn(
                        styles.node,
                        "absolute inline-flex max-w-[36%] -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors hover:border-primary/60 focus-visible:outline-2 focus-visible:outline-ring",
                        postedNoMention.has(h) && "border-dashed",
                      )}
                      style={{
                        left: `${(pos.x / width) * 100}%`,
                        top: pos.y,
                      }}
                    />
                  }
                >
                  <Bee id={member.id} size="sm" />
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      working ? "bg-success" : "border border-muted-foreground/60",
                    )}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate">{member.name.replace(/^@/, "")}</span>
                  <span className="sr-only">{threadRelationshipStatusLabel(member.status, m)}</span>
                </TooltipTrigger>
                <TooltipPopup>
                  {member.name} · {threadRelationshipStatusLabel(member.status, m)}
                </TooltipPopup>
              </Tooltip>
            );
          })}
        </div>
      </div>

      {/* Mentions Legend matching Screenshot 8 */}
      <div className={styles.legend}>
        <span className={styles.legendItem}>
          <ArrowRightIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
          {gt`@mention, width = count`}
        </span>
        <span className={styles.legendItem}>
          <span
            className="inline-block w-4 border-t-2 border-dashed border-primary/70"
            aria-hidden="true"
          />
          {gt`via @all`}
        </span>
        <span className={styles.legendItem}>
          <span
            className="inline-block size-3 rounded-full border border-dashed border-muted-foreground"
            aria-hidden="true"
          />
          {gt`posted with no mention`}
        </span>
        {atAllCount > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-medium text-foreground">
              @all {atAllCount}
            </span>
            <span>{gt`@all posts, drawn by Expand @all`}</span>
          </span>
        )}
      </div>
    </div>
  );
}

export function HiveTimeline({
  live,
  plan,
  title,
  defaultTab = "overview",
  onOpenWorker,
}: {
  live: readonly HiveEvent[];
  plan?: SwarmPlan | null;
  title?: string | undefined;
  defaultTab?: SwarmTab;
  onOpenWorker: OpenWorker;
}) {
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();

  const [replay, setReplay] = useState<HiveReplay>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<0.5 | 1 | 2>(1);
  const [pacing, setPacing] = useState<"even" | "realtime">("even");
  const [tab, setTab] = useState<SwarmTab>(defaultTab);
  const [graphMode, setGraphMode] = useState<GraphMode>("hive");
  const [zoom, setZoom] = useState(1);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [threadsExpanded, setThreadsExpanded] = useState(true);
  const [retiredExpanded, setRetiredExpanded] = useState(true);

  // Search & filter state
  const [boardQuery, setBoardQuery] = useState("");
  const [boardVerifierOnly, setBoardVerifierOnly] = useState(false);
  const [memberQuery, setMemberQuery] = useState("");
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);

  const frame = hiveFrame(live, replay);
  const { timeline, position, members, board, selected } = frame;
  const overview = buildSwarmOverviewModel(frame, plan, {
    executionTitle: gt`Execution`,
    executionGoal: gt`Parallel implementation and research tracks.`,
    verificationTitle: gt`Verification`,
    verificationGoal: gt`Independent review, testing, and checks.`,
    activeTitle: gt`Working`,
    doneTitle: gt`Done`,
  });

  const canAdvance = position < timeline.length;
  const isLive = replay === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Advance the frozen replay using the playback clock.
  useEffect(() => {
    if (!playing || !canAdvance) return;
    const baseMs = 900 / speed;
    const timer = window.setTimeout(() => {
      setReplay((current) => current && { ...current, position: current.position + 1 });
      if (position + 1 === timeline.length) setPlaying(false);
    }, baseMs);
    return () => window.clearTimeout(timer);
  }, [playing, canAdvance, position, timeline.length, speed]);

  const coordLabel = gt`Coordinator`;
  const reportLabels = {
    progress: gt`Progress update`,
    result: gt`Worker result`,
    failure: gt`Worker failure`,
  };
  const displayTitle = title ?? overview.title ?? gt`Swarm`;

  const filteredBoard = board.filter((post) => {
    if (boardVerifierOnly && !verifier(post.from)) return false;
    if (!boardQuery.trim()) return true;
    const q = boardQuery.trim().toLowerCase();
    return (
      post.text.toLowerCase().includes(q) ||
      (post.from?.name.toLowerCase().includes(q) ?? "coordinator".includes(q)) ||
      post.mentions.some((t) => t.includes(q))
    );
  });

  const filterMember = (member: HiveMemberSnapshot) => {
    if (!memberQuery.trim()) return true;
    const q = memberQuery.trim().toLowerCase();
    return (
      member.name.toLowerCase().includes(q) ||
      (member.task?.toLowerCase().includes(q) ?? false) ||
      (member.activity?.toLowerCase().includes(q) ?? false)
    );
  };

  const activeMembers = overview.running.filter(filterMember);
  const standingByMembers = overview.standingBy.filter(filterMember);
  const doneMembers = overview.done.filter(filterMember);

  const eventName =
    selected?.change.kind === "tool"
      ? selected.change.title
      : selected?.change.kind === "status"
        ? selected.change.members.map((member) => member.name).join(", ")
        : "";
  const message = selected?.change.kind === "post" ? selected.change : null;

  return (
    <div className={styles.console} data-swarm-console>
      {/* Top header: Swarm title + Live indicator */}
      <div className={styles.header}>
        <h2 className={styles.headerTitle}>{displayTitle}</h2>
        <span className={styles.liveBadge} data-swarm-live={isLive ? "true" : "false"}>
          <span
            className={cn(styles.liveDot, !isLive && styles.liveDotPaused)}
            aria-hidden="true"
          />
          <span>{isLive ? gt`Live` : gt`Replay`}</span>
        </span>
      </div>

      {/* 4 underline tabs matching Antigravity Swarm UI */}
      <div className={styles.tabs} role="group" aria-label={gt`Swarm views`}>
        {(
          [
            ["overview", gt`Overview`, LayoutGridIcon, null],
            ["board", gt`Board`, MessageSquareIcon, board.length],
            [
              "members",
              gt`Members`,
              UsersIcon,
              overview.running.length + overview.standingBy.length + 1,
            ],
            ["graph", gt`Graph`, GitBranchIcon, null],
          ] as const
        ).map(([id, label, Icon, count]) => (
          <button type="button" key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>
            <Icon aria-hidden="true" />
            <span>{label}</span>
            {count !== null && <small>{count}</small>}
          </button>
        ))}
      </div>

      {/* TAB 1: OVERVIEW */}
      {tab === "overview" && (
        <div className={styles.body} data-swarm-tab="overview">
          {overview.isStarting ? (
            /* Starting state matching Screenshot 1 */
            <div className="flex flex-col items-center gap-4 py-3 text-center">
              <div className="flex items-center justify-center gap-6" aria-hidden="true">
                <BeeAvatarTile crown size="lg" />
                <div className="flex flex-col gap-1.5">
                  <span className="h-1.5 w-1.5 rounded-full bg-success" />
                  <span className="h-1.5 w-1.5 rounded-full bg-primary/70" />
                  <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <BeeAvatarTile id="worker-1" size="sm" />
                  <BeeAvatarTile id="worker-2" size="sm" />
                  <BeeAvatarTile id="worker-3" size="sm" />
                </div>
              </div>

              <h3 className="text-base font-semibold text-foreground">
                {gt`Your swarm is starting`}
              </h3>

              <div className="flex w-full max-w-sm flex-col gap-2.5 text-left">
                <div className="flex items-start gap-3">
                  <BeeAvatarTile crown size="sm" />
                  <div>
                    <p className="text-xs font-semibold text-foreground">{gt`One goal`}</p>
                    <p className="text-xs text-muted-foreground">
                      {gt`The coordinator splits it into tasks.`}
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <BeeAvatarTile id="many-workers" size="sm" />
                  <div>
                    <p className="text-xs font-semibold text-foreground">{gt`Many workers`}</p>
                    <p className="text-xs text-muted-foreground">
                      {gt`Each takes a task, and they run in parallel.`}
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <BeeAvatarTile id="one-board" size="sm" />
                  <div>
                    <p className="text-xs font-semibold text-foreground">{gt`One board`}</p>
                    <p className="text-xs text-muted-foreground">
                      {gt`Updates land here. You step in only when asked.`}
                    </p>
                  </div>
                </div>
              </div>

              <p className="text-xs text-muted-foreground">{gt`Waiting for the first update`}</p>
            </div>
          ) : (
            /* Active / Completed Overview matching Screenshot 3 */
            <>
              {/* GOAL card */}
              {(overview.goalTitle || overview.goalLine) && (
                <section className="rounded-xl border border-border bg-background/60 p-3.5">
                  <p className="text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
                    {gt`Goal`}
                  </p>
                  {overview.goalTitle && (
                    <h3 className="mt-1 text-sm font-semibold text-foreground">
                      {overview.goalTitle}
                    </h3>
                  )}
                  {overview.goalLine && (
                    <p className="mt-1 text-xs text-muted-foreground">{overview.goalLine}</p>
                  )}
                </section>
              )}

              {/* Running card */}
              {overview.running.length > 0 && (
                <section className="rounded-xl border border-border bg-background/60 p-3.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <span
                      className="inline-flex size-3.5 items-center justify-center rounded-full bg-primary/15"
                      aria-hidden="true"
                    >
                      <span className="size-1.5 rounded-full bg-primary" />
                    </span>
                    <span>{gt`Running`}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {overview.running.length}
                    </span>
                  </div>
                  <div className="mt-2.5 flex flex-col gap-2">
                    {overview.running.map((member) => (
                      <button
                        key={member.id}
                        type="button"
                        {...trigger((intent) => onOpenWorker(member.threadId, intent))}
                        className="flex w-full items-start justify-between gap-3 rounded-lg p-1.5 text-left transition-colors hover:bg-muted/60"
                      >
                        <div className="flex min-w-0 items-start gap-2">
                          <Loader2Icon
                            className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary"
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <p className="truncate text-xs font-semibold text-foreground">
                              {member.task ?? member.name}
                            </p>
                            {member.activity && (
                              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                {member.activity}
                              </p>
                            )}
                          </div>
                        </div>
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-2xs font-medium text-foreground">
                          <Bee id={member.id} size="sm" />
                          <span>{member.name.replace(/^@/, "")}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Progress summary bar */}
              <button
                type="button"
                aria-expanded={threadsExpanded}
                onClick={() => setThreadsExpanded((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-background/60 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40"
              >
                <span className="inline-flex items-center gap-2 text-xs font-medium text-foreground">
                  <TaskProgressRing done={overview.doneCount} total={overview.totalCount} />
                  <span className="tabular-nums">
                    {gt`${{ done: overview.doneCount }} of ${{ total: overview.totalCount }} tasks done`}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <span className="tabular-nums">
                    {gt`${{ count: overview.openThreadsCount }} threads open`}
                  </span>
                  <ChevronDownIcon
                    className={cn(
                      "size-3.5 transition-transform duration-150",
                      !threadsExpanded && "-rotate-90",
                    )}
                    aria-hidden="true"
                  />
                </span>
              </button>

              {/* Threads (Workstreams) */}
              {threadsExpanded && overview.threads.length > 0 && (
                <section className="flex flex-col gap-2.5">
                  <h3 className="text-xs font-semibold text-foreground">{gt`Threads`}</h3>
                  {overview.threads.map((thread) => {
                    const statusLabel =
                      thread.status === "done"
                        ? gt`Done`
                        : thread.status === "moving"
                          ? gt`Moving`
                          : gt`Not started`;
                    const dotColor =
                      thread.status === "done"
                        ? "bg-success"
                        : thread.status === "moving"
                          ? "bg-primary"
                          : "bg-muted-foreground/45";
                    const pct =
                      thread.totalCount > 0
                        ? Math.round((thread.doneCount / thread.totalCount) * 100)
                        : 0;
                    return (
                      <button
                        key={thread.id}
                        type="button"
                        onClick={() => {
                          setSelectedThreadId(thread.id);
                          setGraphMode("hive");
                          setTab("graph");
                        }}
                        className="flex w-full flex-col gap-1.5 rounded-xl border border-border bg-background/60 p-3.5 text-left transition-colors hover:border-primary/40 hover:bg-muted/30"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn("size-2 shrink-0 rounded-full", dotColor)}
                              aria-hidden="true"
                            />
                            <span className="truncate text-xs font-semibold text-foreground">
                              {thread.title}
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {statusLabel}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span
                              className="h-1 w-10 overflow-hidden rounded-full bg-muted"
                              aria-hidden="true"
                            >
                              <span
                                className={cn(
                                  "block h-full rounded-full",
                                  thread.status === "done" ? "bg-success" : "bg-primary",
                                )}
                                style={{
                                  width: `${Math.max(thread.status === "moving" ? 25 : 0, pct)}%`,
                                }}
                              />
                            </span>
                            <span className="text-xs tabular-nums text-muted-foreground">
                              {thread.doneCount}/{thread.totalCount}
                            </span>
                            <ChevronRightIcon
                              className="size-3.5 text-muted-foreground"
                              aria-hidden="true"
                            />
                          </div>
                        </div>
                        {thread.goal && (
                          <p className="text-xs text-muted-foreground">{thread.goal}</p>
                        )}
                        {thread.nowActivity && (
                          <p className="truncate text-xs text-muted-foreground">
                            <span className="font-semibold text-foreground">{gt`Now`}</span>{" "}
                            {thread.nowActivity}
                          </p>
                        )}
                      </button>
                    );
                  })}
                </section>
              )}
            </>
          )}

          {/* The team section (shown in both Starting and Active Overview) */}
          <section className="flex flex-col gap-2.5 border-t border-border pt-3">
            <h3 className="text-xs font-semibold text-foreground">{gt`The team`}</h3>
            <div className="flex items-center gap-3 rounded-xl border border-border bg-background/60 p-3">
              <BeeAvatarTile crown sleeping={overview.running.length === 0} size="lg" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-foreground">{coordLabel}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {overview.coordinatorLastPost?.text ??
                    gt`Coordinates tasks and integrates results`}
                </p>
              </div>
            </div>

            {members.length > 0 && (
              <div className="flex flex-wrap items-start gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setTab("members")}
                  className="flex flex-col items-center gap-1 rounded-xl p-1 text-center transition-colors hover:bg-muted/60"
                >
                  <span className="inline-flex size-10 items-center justify-center rounded-xl border-2 border-foreground/80 bg-card">
                    <UsersIcon className="size-4 text-foreground" aria-hidden="true" />
                  </span>
                  <span className="text-2xs font-medium text-foreground">{gt`All`}</span>
                </button>
                {members.map((member) => {
                  const working = isWorkingStatus(member.status);
                  const settled = isSettledStatus(member.status);
                  return (
                    <button
                      key={member.id}
                      type="button"
                      {...trigger((intent) => onOpenWorker(member.threadId, intent))}
                      className="flex max-w-16 flex-col items-center gap-1 rounded-xl p-1 text-center transition-colors hover:bg-muted/60"
                    >
                      <BeeAvatarTile
                        id={member.id}
                        working={working}
                        sleeping={!working && !settled}
                        size="md"
                      />
                      <span className="w-full truncate text-2xs text-muted-foreground">
                        {member.name}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: BOARD (matches Screenshot 4) */}
      {tab === "board" && (
        <div className={styles.body} data-swarm-tab="board">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <SearchIcon
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                type="search"
                value={boardQuery}
                onChange={(e) => setBoardQuery(e.currentTarget.value)}
                placeholder={gt`Search`}
                aria-label={gt`Search board`}
                className="h-8 w-full rounded-lg border border-border bg-background/70 pr-3 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </div>
            <button
              type="button"
              aria-pressed={boardVerifierOnly}
              aria-label={gt`Filter verifier findings`}
              onClick={() => setBoardVerifierOnly((v) => !v)}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors",
                boardVerifierOnly
                  ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border bg-background/70 text-muted-foreground hover:text-foreground",
              )}
            >
              <FilterIcon className="size-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">{gt`Findings`}</span>
            </button>
          </div>

          {filteredBoard.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {board.length === 0 ? gt`No board posts yet` : gt`No matching posts`}
            </p>
          ) : (
            <ol className="flex max-h-[52vh] flex-col divide-y divide-border/60 overflow-y-auto">
              {filteredBoard.map((post) => {
                const isCoord = post.from === null;
                return (
                  <li key={post.id} className="flex items-start gap-3 py-3 first:pt-1">
                    <BeeAvatarTile
                      id={post.from?.id}
                      crown={isCoord}
                      size="sm"
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="font-semibold text-foreground">
                            {post.from?.name ?? "@coordinator"}
                          </span>
                          <ArrowRightIcon
                            aria-hidden="true"
                            className="size-3 text-muted-foreground"
                          />
                          <span className="text-muted-foreground">
                            {post.report
                              ? reportLabels[post.report]
                              : post.mentions.length
                                ? post.mentions.map((target) => `@${target}`).join(" ")
                                : `#${post.channel}`}
                          </span>
                          {verifier(post.from) && (
                            <span className="ms-1 inline-flex items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-3xs font-medium text-primary">
                              <ShieldIcon className="size-2.5" aria-hidden="true" />
                              {gt`Verifier finding`}
                            </span>
                          )}
                        </div>
                        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                          #{post.seq} · {formatClock(post.at)}
                        </span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-xs leading-relaxed text-foreground/90">
                        {renderInlineMentions(post.text)}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      )}

      {/* TAB 3: MEMBERS (matches Screenshot 5) */}
      {tab === "members" && (
        <div className={styles.body} data-swarm-tab="members">
          <div className="relative">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              value={memberQuery}
              onChange={(e) => setMemberQuery(e.currentTarget.value)}
              placeholder={gt`Search members`}
              aria-label={gt`Search members`}
              className="h-8 w-full rounded-lg border border-border bg-background/70 pr-3 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <div className="flex max-h-[52vh] flex-col gap-4 overflow-y-auto">
            {/* Coordinator row */}
            <div className="flex items-start gap-3 border-b border-border/60 pb-3">
              <BeeAvatarTile crown sleeping={overview.running.length === 0} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-xs font-semibold text-foreground">@coordinator</span>
                    <span className="text-xs text-muted-foreground">{coordLabel}</span>
                  </div>
                  {overview.coordinatorLastPost && (
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      #{overview.coordinatorLastPost.seq}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {overview.coordinatorLastPost?.text ?? gt`No posts yet`}
                </p>
              </div>
            </div>

            {/* ACTIVE group */}
            {activeMembers.length > 0 && (
              <section className="flex flex-col gap-2">
                <h3 className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                  {gt`Active`} <span className="tabular-nums">{activeMembers.length}</span>
                </h3>
                {activeMembers.map((member) => (
                  <button
                    key={member.id}
                    type="button"
                    {...trigger((intent) => onOpenWorker(member.threadId, intent))}
                    className="flex w-full items-start gap-3 rounded-lg p-1.5 text-left transition-colors hover:bg-muted/60"
                  >
                    <BeeAvatarTile id={member.id} working size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="flex items-baseline gap-1.5">
                          <span className="text-xs font-semibold text-foreground">
                            {member.name}
                          </span>
                          <span className="text-xs font-medium text-primary">{gt`Working`}</span>
                        </div>
                        {member.lastPostSeq && (
                          <span className="font-mono text-2xs text-muted-foreground">
                            #{member.lastPostSeq}
                          </span>
                        )}
                      </div>
                      {member.task && (
                        <p className="truncate text-xs text-foreground/85">{member.task}</p>
                      )}
                      <p className="truncate text-xs text-muted-foreground">
                        {member.activity ?? member.lastPostText ?? gt`No posts yet`}
                      </p>
                    </div>
                  </button>
                ))}
              </section>
            )}

            {/* STANDING BY group */}
            {standingByMembers.length > 0 && (
              <section className="flex flex-col gap-2">
                <h3 className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
                  {gt`Standing by`} <span className="tabular-nums">{standingByMembers.length}</span>
                </h3>
                {standingByMembers.map((member) => (
                  <button
                    key={member.id}
                    type="button"
                    {...trigger((intent) => onOpenWorker(member.threadId, intent))}
                    className="flex w-full items-start gap-3 rounded-lg p-1.5 text-left transition-colors hover:bg-muted/60"
                  >
                    <BeeAvatarTile id={member.id} sleeping size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="flex min-w-0 items-baseline gap-1.5">
                          <span className="shrink-0 text-xs font-semibold text-foreground">
                            {member.name}
                          </span>
                          {member.task && (
                            <span className="truncate text-xs text-muted-foreground">
                              {member.task}
                            </span>
                          )}
                        </div>
                        {member.lastPostSeq && (
                          <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                            #{member.lastPostSeq}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {member.lastPostText ?? member.activity ?? gt`No posts yet`}
                      </p>
                    </div>
                  </button>
                ))}
              </section>
            )}

            {/* RETIRED group (collapsible accordion with chevron) */}
            {doneMembers.length > 0 && (
              <section className="flex flex-col gap-2 border-t border-border/60 pt-3">
                <button
                  type="button"
                  aria-expanded={retiredExpanded}
                  onClick={() => setRetiredExpanded((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 text-left text-2xs font-semibold tracking-wider text-muted-foreground uppercase hover:text-foreground"
                >
                  <span>
                    {gt`Retired`} <span className="tabular-nums">{doneMembers.length}</span>
                  </span>
                  <ChevronDownIcon
                    className={cn(
                      "size-3.5 transition-transform duration-150",
                      retiredExpanded && "rotate-180",
                    )}
                    aria-hidden="true"
                  />
                </button>
                {retiredExpanded &&
                  doneMembers.map((member) => (
                    <button
                      key={member.id}
                      type="button"
                      {...trigger((intent) => onOpenWorker(member.threadId, intent))}
                      className="flex w-full items-start gap-3 rounded-lg p-1.5 text-left opacity-80 transition-colors hover:bg-muted/60 hover:opacity-100"
                    >
                      <BeeAvatarTile id={member.id} size="md" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <div className="flex min-w-0 items-baseline gap-1.5">
                            <span className="shrink-0 text-xs font-semibold text-foreground">
                              {member.name}
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {threadRelationshipStatusLabel(member.status, m)}
                            </span>
                          </div>
                          {member.lastPostSeq && (
                            <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                              #{member.lastPostSeq}
                            </span>
                          )}
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {member.lastPostText ?? member.task ?? gt`No posts yet`}
                        </p>
                      </div>
                    </button>
                  ))}
              </section>
            )}

            {activeMembers.length === 0 &&
              standingByMembers.length === 0 &&
              doneMembers.length === 0 && (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  {members.length === 0 ? gt`No agents yet` : gt`No matching members`}
                </p>
              )}
          </div>
        </div>
      )}

      {/* TAB 4: GRAPH (Hive | Mentions, matching Screenshots 6, 7, 8) */}
      {tab === "graph" && (
        <div className={styles.body} data-swarm-tab="graph">
          {/* Playback scrubber bar */}
          <div className={styles.transport}>
            <button
              type="button"
              aria-label={gt`Jump to start`}
              disabled={position === 0}
              onClick={() => {
                setPlaying(false);
                setReplay({ events: timeline, position: 0 });
              }}
            >
              <SkipBackIcon className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label={gt`Previous`}
              disabled={!position}
              onClick={() => {
                setPlaying(false);
                setReplay({ events: timeline, position: position - 1 });
              }}
            >
              <ChevronLeftIcon className="size-3.5" />
            </button>
            <button
              type="button"
              disabled={!timeline.length}
              aria-label={playing ? gt`Pause replay` : gt`Play replay`}
              onClick={() => {
                if (playing) {
                  setPlaying(false);
                  return;
                }
                setReplay({ events: timeline, position: canAdvance ? position : 0 });
                setPlaying(true);
              }}
              className="bg-muted"
            >
              {playing ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
            </button>
            <button
              type="button"
              aria-label={gt`Next`}
              disabled={!canAdvance}
              onClick={() => {
                setPlaying(false);
                setReplay({ events: timeline, position: position + 1 });
              }}
            >
              <ChevronRightIcon className="size-3.5" />
            </button>
            <input
              type="range"
              aria-label={gt`Swarm timeline`}
              min="0"
              max={timeline.length}
              value={position}
              disabled={!timeline.length}
              onChange={(e) => {
                setPlaying(false);
                setReplay({ events: timeline, position: e.currentTarget.valueAsNumber });
              }}
            />
            <output className="text-xs tabular-nums">
              {position} / {timeline.length}
            </output>
            <button
              type="button"
              aria-pressed={isLive}
              onClick={() => {
                setPlaying(false);
                setReplay(null);
              }}
            >
              <RadioIcon className="size-3.5" />
              <span>{gt`Live`}</span>
            </button>
          </div>

          {/* Graph toolbar: post stats, Hive|Mentions toggle, Hide inactive, pacing, speed, zoom */}
          <div className={styles.graphToolbar}>
            <div className="flex flex-wrap items-center gap-3">
              <span className="tabular-nums">
                <strong className="font-semibold text-foreground">
                  {gt`${{ count: board.length }} posts`}
                </strong>{" "}
                {gt`over ${{ duration: formatDuration(overview.durationMs) }}`}
              </span>

              <div className={styles.segmented} role="group" aria-label={gt`Graph mode`}>
                <button
                  type="button"
                  aria-pressed={graphMode === "hive"}
                  onClick={() => setGraphMode("hive")}
                >
                  <HexagonIcon aria-hidden="true" />
                  <span>{gt`Hive`}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={graphMode === "mentions"}
                  onClick={() => setGraphMode("mentions")}
                >
                  <NetworkIcon aria-hidden="true" />
                  <span>{gt`Mentions`}</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {graphMode === "mentions" && (
                <>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={hideInactive}
                      onChange={(e) => setHideInactive(e.currentTarget.checked)}
                      className="accent-primary"
                    />
                    <span>{gt`Hide inactive`}</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={expandAll}
                      onChange={(e) => setExpandAll(e.currentTarget.checked)}
                      className="accent-primary"
                    />
                    <span>{gt`Expand @all`}</span>
                  </label>
                </>
              )}

              <button
                type="button"
                onClick={() => setPacing((p) => (p === "even" ? "realtime" : "even"))}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <span>{pacing === "even" ? gt`Even pacing` : gt`Real time`}</span>
                <ChevronDownIcon className="size-3" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => setSpeed((s) => (s === 1 ? 2 : s === 2 ? 0.5 : 1))}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <span>{speed}×</span>
                <ChevronDownIcon className="size-3" aria-hidden="true" />
              </button>

              {graphMode === "hive" && (
                <div className="inline-flex items-center gap-0.5 border-s border-border ps-2">
                  <button
                    type="button"
                    aria-label={gt`Zoom out`}
                    onClick={() => setZoom((z) => Math.max(0.75, +(z - 0.15).toFixed(2)))}
                    className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <MinusIcon className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={gt`Zoom in`}
                    onClick={() => setZoom((z) => Math.min(1.3, +(z + 0.15).toFixed(2)))}
                    className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <PlusIcon className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={gt`Reset zoom`}
                    onClick={() => setZoom(1)}
                    className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <Maximize2Icon className="size-3" />
                  </button>
                </div>
              )}
            </div>
          </div>

          {graphMode === "hive" ? (
            <HiveComb
              members={members}
              threads={overview.threads}
              selected={selected}
              selectedThreadId={selectedThreadId}
              zoom={zoom}
              onSelectThread={setSelectedThreadId}
              onOpenWorker={onOpenWorker}
              onShowMembers={() => setTab("members")}
            />
          ) : (
            <MentionsGraph
              members={members}
              board={board}
              hideInactive={hideInactive}
              expandAll={expandAll}
              onOpenWorker={onOpenWorker}
            />
          )}
        </div>
      )}

      {/* Selected timeline event footer */}
      {selected && tab === "graph" && (
        <p className={styles.detail}>
          <time dateTime={new Date(selected.at).toISOString()}>{formatClock(selected.at)}</time>
          <span className="truncate">
            {eventName || (message?.report ? reportLabels[message.report] : message?.channel)}
          </span>
          {selected.change.kind === "status" && (
            <span>· {threadRelationshipStatusLabel(selected.change.status, m)}</span>
          )}
        </p>
      )}
    </div>
  );
}
