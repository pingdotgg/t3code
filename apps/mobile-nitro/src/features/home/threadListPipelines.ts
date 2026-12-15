import {
  aggregatePipelineStepStatus,
  isShellPossiblyStuck,
  livePipelineRunOf,
  pipelineAttentionTargets,
  pipelineEarlierFoldKey,
  pipelineParentsOfSteps,
  pipelineProgressSegments,
  pipelineShownSteps,
  pipelineStepAttempts,
  pipelineStepLabel,
  threadBackgroundWait,
  type PipelineLiveRuns,
  type PipelineProgressStatus,
  type PipelineStepWaitOf,
  type PossiblyStuckClock,
} from "@t3tools/client-runtime/state/pipeline-nesting";
import { partitionPipelineThreadList } from "@t3tools/client-runtime/state/pipeline-thread-list";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import {
  buildProjectFolderSections,
  createMemoizedSettledThreadSorter,
  deriveThreadListShelves,
  filterVisibleThreadListThreads,
  getThreadListV2OrderedSection,
  layoutThreadGroupSection,
  relativeTime,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  searchThreadList,
  spliceProjectFolderListItems,
  threadHasUnseenCompletion,
  threadListV2ListItemsAreEqual,
  withThreadGroupHeadings,
  type ThreadListPendingTask,
  type ThreadListSection,
  type ThreadListV2GroupHeading,
  type ThreadListV2GroupHeadingPlacement,
  type ThreadListV2GroupListItem,
  type ThreadListV2Item,
  type ThreadListV2Layout,
  type ThreadListV2ListItem,
  type ThreadListV2ProjectFolders,
  type ThreadListV2Status,
  type ThreadListV2ThreadListItem,
} from "@t3tools/client-runtime/state/thread-list";
import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
  type ThreadMoveAvailability,
} from "@t3tools/client-runtime/state/thread-order";
import {
  filterSearchableThreads,
  threadSearchMatchKey,
} from "@t3tools/client-runtime/state/thread-search";
import {
  canSnooze,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, PipelineRunSummary, ProjectId } from "@t3tools/contracts";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";
import { mFallback, type M } from "gt-i18n";

/** The shared list status, or stuck when background work outlived the user's threshold. */
export type ThreadRowStatus = ThreadListV2Status | "stuck";

export interface PipelineSegment {
  readonly stepId: string;
  readonly status: PipelineProgressStatus;
}

export interface PipelineThreadListItem extends ThreadListV2Item {
  /** A pipeline step, listed under its parent. */
  readonly nested?: boolean;
  /** Whether this is the last step of its pipeline. */
  readonly isLastStep?: boolean;
  /** Background work outlived the user's threshold since the last turn ended. */
  readonly possiblyStuck?: boolean;
  /** On a pipeline's parent: what its steps and live run need. On a step: what it needs. */
  readonly stepStatus?: ReturnType<typeof aggregatePipelineStepStatus>;
  /** On a pipeline step: its label under the parent. */
  readonly stepLabel?: string;
  /** On a step of a live run that will redo it: its finished state is not news. */
  readonly suppressUnseenDone?: boolean;
  /** On an earlier attempt of a step: its number, shown dimmed. */
  readonly earlierAttempt?: number;
  /** The fold row of a pipeline's earlier attempts. `thread` is the parent. */
  readonly earlierFold?: {
    readonly foldKey: string;
    readonly count: number;
    readonly expanded: boolean;
  };
  /** On a pipeline's parent: the step its attention badge opens; null opens the parent. */
  readonly attentionTarget?: EnvironmentThreadShell | null;
  /** On a pipeline's parent: the name of `attentionTarget`. */
  readonly attentionLabel?: string;
  /** On a pipeline's parent: one progress bar segment per step, in run order. */
  readonly pipelineProgress?: ReadonlyArray<PipelineSegment>;
  /** On a pipeline's parent with step rows: whether they all show. */
  readonly pipelineExpanded?: boolean;
}

export interface PipelineThreadListLayout extends Omit<ThreadListV2Layout, "items"> {
  readonly items: PipelineThreadListItem[];
  readonly stuckCount: number;
  readonly stuckShelfHeaderIndex: number | null;
}

export interface PipelineThreadRowListItem extends Omit<ThreadListV2ThreadListItem, "item"> {
  readonly item: PipelineThreadListItem;
}

export interface StuckShelfListItem {
  readonly type: "v2-stuck-shelf";
  readonly key: "v2-stuck-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export type PipelineThreadListListItem<P extends ThreadListPendingTask = ThreadListPendingTask> =
  | Exclude<ThreadListV2ListItem<P>, ThreadListV2ThreadListItem>
  | PipelineThreadRowListItem
  | StuckShelfListItem;

const threadKey = (thread: { readonly environmentId: EnvironmentId; readonly id: string }) =>
  `${thread.environmentId}:${thread.id}`;

/**
 * The threads past the user's threshold. The list keys its layout on this set, not on the
 * clock, so a minute tick rebuilds nothing until a thread actually crosses the line.
 */
export function possiblyStuckThreadKeys(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  stuckClockOf: (environmentId: EnvironmentId) => PossiblyStuckClock | undefined,
): ReadonlyArray<string> {
  return threads
    .filter((thread) => isShellPossiblyStuck(thread, stuckClockOf(thread.environmentId)))
    .map(threadKey)
    .sort();
}

export function resolvePipelineRowStatus(
  thread: Parameters<typeof resolveThreadListV2RowStatus>[0],
  possiblyStuck = false,
): ThreadRowStatus {
  const status = resolveThreadListV2RowStatus(thread);
  if (possiblyStuck && (status === "ready" || status === "waiting")) return "stuck";
  return status;
}

/** `getThreadListV2OrderedSection` where a pipeline's steps move with their parent, holding no place of their own. */
export function getPipelineOrderedSection(
  input: Parameters<typeof getThreadListV2OrderedSection>[0],
): EnvironmentThreadShell[] {
  const parentOfStep = pipelineParentsOfSteps(
    filterVisibleThreadListThreads(input.threads, {
      delegatedUnderParent: input.delegatedUnderParent,
    }),
  );
  return getThreadListV2OrderedSection(
    parentOfStep.size === 0
      ? input
      : {
          ...input,
          threads: input.threads.filter((thread) => !parentOfStep.has(threadKey(thread))),
        },
  );
}

function samePipelineProgress(
  left: ReadonlyArray<PipelineSegment> | undefined,
  right: ReadonlyArray<PipelineSegment> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every(
    (segment, index) =>
      segment.stepId === right[index]!.stepId && segment.status === right[index]!.status,
  );
}

/** `threadListV2ListItemsAreEqual` for thread rows, including what pipelines and Possibly stuck add. */
export function pipelineThreadRowsAreEqual(
  previous: PipelineThreadRowListItem,
  next: PipelineThreadRowListItem,
): boolean {
  const left = previous.item;
  const right = next.item;
  return (
    threadListV2ListItemsAreEqual(previous, next) &&
    left.possiblyStuck === right.possiblyStuck &&
    left.nested === right.nested &&
    left.isLastStep === right.isLastStep &&
    left.stepStatus === right.stepStatus &&
    left.stepLabel === right.stepLabel &&
    left.suppressUnseenDone === right.suppressUnseenDone &&
    left.earlierAttempt === right.earlierAttempt &&
    left.earlierFold?.foldKey === right.earlierFold?.foldKey &&
    left.earlierFold?.count === right.earlierFold?.count &&
    left.earlierFold?.expanded === right.earlierFold?.expanded &&
    left.attentionTarget === right.attentionTarget &&
    left.attentionLabel === right.attentionLabel &&
    left.pipelineExpanded === right.pipelineExpanded &&
    samePipelineProgress(left.pipelineProgress, right.pipelineProgress)
  );
}

function resolveWokeAt(thread: EnvironmentThreadShell, now: string): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, { now });
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

function resolveTimeLabel(
  item: PipelineThreadListItem,
  showSnoozeWakeLabel: boolean,
  resolve: M,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant !== "slim" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      threadHasUnseenCompletion(thread))
  )
    return "";
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

export function buildPipelineThreadListListItems<P extends ThreadListPendingTask>(input: {
  readonly items: ReadonlyArray<PipelineThreadListItem>;
  readonly pendingTasks: ReadonlyArray<P>;
  readonly projectFolders?: ThreadListV2Layout["projectFolders"];
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly stuckCount?: number;
  readonly stuckShelfExpanded?: boolean;
  readonly stuckShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly groupHeadings?: ThreadListV2Layout["groupHeadings"];
  readonly resolve?: M;
}): PipelineThreadListListItem<P>[] {
  const resolve = input.resolve ?? mFallback;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const headings = input.groupHeadings ?? [];
  // A Snoozed heading that shows one wake time for its rows replaces their own labels.
  const sharedWakeGroups = new Set(
    headings.flatMap(({ heading }) => (heading.sharedWakeAt !== null ? [heading.group.id] : [])),
  );
  const threadItems = input.items.map((item): PipelineThreadListListItem<P> => {
    const snoozeWakeLabelText =
      item.snoozed &&
      item.thread.snoozedUntil != null &&
      input.snoozeLabelNow !== undefined &&
      !(item.thread.group && sharedWakeGroups.has(item.thread.group.id))
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      item.nested !== true &&
      item.earlierFold === undefined &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
        : undefined;
    const move =
      item.variant === "card" ? input.moveAvailability?.get(threadKey(item.thread)) : undefined;
    return {
      type: "v2-thread",
      key: `v2-thread:${threadKey(item.thread)}${item.earlierFold ? "#earlier" : ""}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages: queuedThreadKeys?.has(threadKey(item.thread)) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map(
    (pendingTask, index): PipelineThreadListListItem<P> => ({
      type: "v2-pending",
      key: `v2-${pendingTask.key}`,
      pendingTask,
      showPendingDivider: index === 0,
      showTrailingDivider: false,
    }),
  );
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const stuckCount = input.stuckCount ?? 0;
  const stuckShelfHeaderIndex = input.stuckShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const stuckEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const workingEnd = stuckShelfHeaderIndex ?? stuckEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const toGroupItem = (heading: ThreadListV2GroupHeading): ThreadListV2GroupListItem => ({
    type: "v2-group",
    key: `v2-${heading.key}`,
    heading,
    sharedWakeLabelText:
      heading.sharedWakeAt !== null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(heading.sharedWakeAt, { now: input.snoozeLabelNow }, resolve)
        : undefined,
  });
  const section = (start: number, end: number, sections: ReadonlyArray<ThreadListSection>) =>
    withThreadGroupHeadings(threadItems, start, end, headings, sections, toGroupItem);
  const folders = input.projectFolders;
  // Folders list only the active section, whose rows have no headings.
  const pinnedEnd = folders?.[0]?.startIndex ?? activeEnd;
  const result: PipelineThreadListListItem<P>[] = [
    ...pendingItems,
    ...(folders != null
      ? [
          ...section(0, pinnedEnd, ["pinned"]),
          ...spliceProjectFolderListItems(threadItems, activeEnd, folders, shelfDisabled).slice(
            pinnedEnd,
          ),
        ]
      : section(0, activeEnd, ["pinned", "active"])),
  ];
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "v2-working-shelf",
      key: "v2-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(workingShelfHeaderIndex, workingEnd, ["working"]));
  }
  if (stuckShelfHeaderIndex !== null && stuckCount > 0) {
    result.push({
      type: "v2-stuck-shelf",
      key: "v2-stuck-shelf",
      count: stuckCount,
      expanded: input.stuckShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(stuckShelfHeaderIndex, stuckEnd));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(snoozedShelfHeaderIndex, snoozedEnd, ["snoozed"]));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "v2-settled-shelf",
      key: "v2-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(settledShelfHeaderIndex, threadItems.length, ["settled"]));
  }
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

let sortSettledThreadsReusingLast:
  | ReturnType<typeof createMemoizedSettledThreadSorter<EnvironmentThreadShell>>
  | undefined;

const NO_CONTENT_ONLY_KEYS: ReadonlySet<string> = new Set();

type RunStatusInput = Pick<
  PipelineRunSummary,
  "status" | "currentStepIndex" | "steps" | "pauseReason"
>;

/** What a pipeline's parent row shows for its steps and live run; the row merges it with its own status. */
function resolveStepStatus(
  steps: ReadonlyArray<EnvironmentThreadShell>,
  run: RunStatusInput | null | undefined,
  waitOf: PipelineStepWaitOf<EnvironmentThreadShell>,
) {
  return aggregatePipelineStepStatus(steps, resolveThreadListV2Status, run, waitOf);
}

/** The shared `buildThreadListV2Items` with apps/mobile's pipeline nesting and Possibly stuck shelf. */
export function buildPipelineThreadListItems(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly delegatedUnderParent?: ReadonlySet<string>;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  /** Titles a search also matches, by `environmentId:projectId`; leave scratch projects out. */
  readonly projectTitleByKey?: ReadonlyMap<string, string>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly projectFolders?: ThreadListV2ProjectFolders | null;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Groups toggled away from how their section starts (see threadGroupCollapseKey). */
  readonly toggledGroupKeys?: ReadonlySet<string>;
  /** Threads past the Possibly stuck threshold, as `environmentId:threadId`; see `possiblyStuckThreadKeys`. */
  readonly stuckThreadKeys?: ReadonlySet<string>;
  readonly stuckShelfExpanded?: boolean;
  /** Live pipeline runs of every environment that offers pipelines. */
  readonly pipelineRuns?: PipelineLiveRuns;
  /** Pipeline parents (and `#earlier` folds), as `environmentId:threadId`, that list all their steps. */
  readonly expandedPipelineKeys?: ReadonlyArray<string>;
}): PipelineThreadListLayout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getPipelineOrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const scopedProjectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const projectFolders = input.projectFolders ?? null;
  const workingShelfEnabled = input.workingShelfEnabled === true && projectFolders === null;
  sortSettledThreadsReusingLast ??= createMemoizedSettledThreadSorter<EnvironmentThreadShell>();
  const isStuck = (thread: EnvironmentThreadShell) =>
    input.stuckThreadKeys?.has(threadKey(thread)) === true;
  const waitOf: PipelineStepWaitOf<EnvironmentThreadShell> = (thread) => {
    const wait = threadBackgroundWait(thread);
    return wait !== null && isStuck(thread) ? "possibly_stuck" : wait;
  };
  const partition = partitionPipelineThreadList({
    threads: input.threads,
    now,
    environmentId: input.environmentId,
    scopedProjectKeys,
    delegatedUnderParent: input.delegatedUnderParent,
    settlementEnvironmentIds: input.settlementEnvironmentIds,
    snoozeEnvironmentIds: input.snoozeEnvironmentIds,
    queuedThreadKeys: input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined,
    workingShelfEnabled,
    sortActiveBySend: projectFolders !== null,
    isWorking: input.isWorking,
    inboxReturnAt: input.inboxReturnAt,
    sortSettled: sortSettledThreadsReusingLast,
    liveRuns: input.pipelineRuns,
    waitOf,
  });
  const { stepsByParentKey, parentKeyByStepKey } = partition;

  if (foldSearchQuery(input.searchQuery).length > 0) {
    // Searching lists every match by rank across shelves, then threads listed for their
    // messages in the server's order. Each row keeps its shelf's look.
    const { projectTitleByKey, environmentLabelById } = input;
    const { titleMatches, contentMatches } = searchThreadList(
      filterSearchableThreads(partition.searchableThreads),
      input.searchQuery,
      input.matchedThreadKeys,
      Date.parse(now),
      {
        ...(projectTitleByKey === undefined
          ? {}
          : {
              projectTitleOf: (thread) =>
                projectTitleByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null,
            }),
        ...(environmentLabelById === undefined
          ? {}
          : {
              environmentLabelOf: (thread) =>
                environmentLabelById.get(thread.environmentId) ?? null,
            }),
      },
    );
    const contentOnlyThreadKeys = new Set(
      contentMatches.map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
    );
    // A step looks like its run's row.
    const withSteps = (threads: readonly EnvironmentThreadShell[]) =>
      threads.flatMap((thread) => [thread, ...(stepsByParentKey.get(threadKey(thread)) ?? [])]);
    const slim = new Set(withSteps([...partition.snoozedThreads, ...partition.settledThreads]));
    const snoozedThreads = new Set(withSteps(partition.snoozedThreads));
    const pinnedThreads = new Set(partition.pinnedThreads);
    const results = [...titleMatches, ...contentMatches];
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveWokeAt(thread, now),
        isLast: index === results.length - 1,
      })),
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      workingCount: 0,
      workingShelfHeaderIndex: null,
      stuckCount: 0,
      stuckShelfHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  // A pending reorder can split a group, so its members are put back together.
  const orderedPinned = adjacentGroupMembers(
    applyPendingThreadOrder(partition.pinnedThreads, "pinned", pending),
  );
  const orderedActive =
    projectFolders !== null || workingShelfEnabled
      ? partition.activeThreads
      : adjacentGroupMembers(
          applyPendingThreadOrder(partition.activeThreads, "active", pending),
          true,
        );
  const selectedThreadKey = input.selectedThreadKey ?? null;
  // An open step keeps its run's row in view, so shelves and folders look for the parent.
  const selectedRowKey =
    selectedThreadKey === null
      ? null
      : (parentKeyByStepKey.get(selectedThreadKey) ?? selectedThreadKey);
  const shelves = deriveThreadListShelves({
    workingThreads: partition.workingThreads,
    snoozedThreads: partition.snoozedThreads,
    settledThreads: partition.settledThreads,
    workingShelfExpanded: input.workingShelfExpanded === true,
    snoozedShelfExpanded: input.snoozedShelfExpanded === true,
    settledShelfExpanded: input.settledShelfExpanded !== false,
    workingRouteThreadKey: selectedRowKey,
    parkedRouteThreadKey: selectedRowKey,
    settledLimit: input.settledLimit ?? Number.POSITIVE_INFINITY,
  });
  const visibleStuck =
    input.stuckShelfExpanded === true
      ? partition.stuckThreads
      : partition.stuckThreads.filter((thread) => threadKey(thread) === selectedRowKey);

  const expandedPipelines = new Set(input.expandedPipelineKeys);
  const items: PipelineThreadListItem[] = [];
  const groupHeadings: ThreadListV2GroupHeadingPlacement[] = [];
  // A parent's steps follow it directly, so the list reads in the order it draws. A collapsed
  // pipeline shows its progress bar instead, keeping only the open step's row.
  const pushRow = (
    thread: EnvironmentThreadShell,
    row: Omit<PipelineThreadListItem, "thread" | "isLast">,
  ) => {
    const key = threadKey(thread);
    const steps = stepsByParentKey.get(key);
    const run = livePipelineRunOf(input.pipelineRuns, thread);
    const isRun = thread.pipeline != null && thread.pipeline.stepId === null;
    const progress = isRun
      ? pipelineProgressSegments(run, steps ?? [], resolveThreadListV2Status, waitOf)
      : [];
    const expanded = expandedPipelines.has(key);
    const attempts = steps === undefined ? undefined : pipelineStepAttempts(run, steps);
    const attention = isRun
      ? pipelineAttentionTargets(run, steps ?? [], resolveThreadListV2Status, waitOf)
      : undefined;
    const foldKey = pipelineEarlierFoldKey(key);
    const foldExpanded = expandedPipelines.has(foldKey);
    const shown =
      attempts === undefined
        ? undefined
        : pipelineShownSteps(attempts, {
            expanded,
            foldExpanded,
            isOpen: (step) => threadKey(step) === selectedThreadKey,
          });
    items.push({
      thread,
      ...row,
      ...(isStuck(thread) ? { possiblyStuck: true } : {}),
      isLast: false,
      ...(steps === undefined && run === undefined
        ? {}
        : { stepStatus: resolveStepStatus(steps ?? [], run, waitOf) }),
      ...(progress.length === 0
        ? {}
        : { pipelineProgress: progress.map(({ stepId, status }) => ({ stepId, status })) }),
      ...(steps === undefined ? {} : { pipelineExpanded: expanded }),
      ...(attention === undefined
        ? {}
        : {
            attentionTarget: attention.target,
            ...(attention.target == null
              ? {}
              : { attentionLabel: pipelineStepLabel(input.pipelineRuns, attention.target) }),
          }),
    });
    const stepItem = (
      step: EnvironmentThreadShell,
      earlierAttempt?: number,
    ): PipelineThreadListItem => {
      const stepKey = threadKey(step);
      const attentionStatus = attention?.attentionThreads.get(stepKey);
      return {
        thread: step,
        variant: "slim",
        snoozed: false,
        pinned: false,
        wokeAt: null,
        isLast: false,
        nested: true,
        ...(isStuck(step) ? { possiblyStuck: true } : {}),
        stepLabel: pipelineStepLabel(input.pipelineRuns, step),
        ...(attentionStatus === undefined ? {} : { stepStatus: attentionStatus }),
        ...(attempts?.redoKeys.has(stepKey) ? { suppressUnseenDone: true } : {}),
        ...(earlierAttempt === undefined ? {} : { earlierAttempt }),
      };
    };
    const stepItems: PipelineThreadListItem[] = [
      ...(shown?.current.map((step) => stepItem(step)) ?? []),
      ...(shown !== undefined && shown.foldCount > 0
        ? [
            {
              thread,
              variant: "slim" as const,
              snoozed: false,
              pinned: false,
              wokeAt: null,
              isLast: false,
              nested: true,
              earlierFold: { foldKey, count: shown.foldCount, expanded: foldExpanded },
            },
          ]
        : []),
      ...(shown?.earlier.map((entry) => stepItem(entry.thread, entry.attempt)) ?? []),
    ];
    stepItems.forEach((stepEntry, index) => {
      items.push({ ...stepEntry, isLastStep: index === stepItems.length - 1 });
    });
  };
  const push = (
    section: ThreadListSection,
    listed: ReadonlyArray<EnvironmentThreadShell>,
    shape: Pick<ThreadListV2Item, "variant" | "snoozed" | "pinned">,
    loaded: ReadonlyArray<EnvironmentThreadShell> | null = listed,
  ) => {
    // A closed shelf keeps only the open thread. Its group cannot expand until the shelf opens.
    const grouped =
      loaded === null || shape.variant === "folder"
        ? { threads: listed, outlines: null, headings: [], ends: null, activeIds: null }
        : layoutThreadGroupSection({
            threads: listed,
            loaded,
            section,
            // Step rows shift the list, so headings are placed by row offset below.
            startIndex: 0,
            toggledGroupKeys: input.toggledGroupKeys,
            selectedThreadKey,
          });
    const offsets: number[] = [];
    for (const thread of grouped.threads) {
      offsets.push(items.length);
      pushRow(thread, {
        outline: grouped.outlines?.get(thread),
        ...(grouped.ends?.has(thread) ? { groupEnd: true } : {}),
        ...(thread.group && grouped.activeIds?.has(thread.group.id) ? { groupActive: true } : {}),
        ...shape,
        // A pinned group brings its unpinned members into Pinned.
        pinned: shape.pinned && thread.pinnedAt != null,
        wokeAt: shape.variant !== "slim" ? resolveWokeAt(thread, now) : null,
      });
    }
    offsets.push(items.length);
    groupHeadings.push(
      ...grouped.headings.map((placement) => ({ ...placement, index: offsets[placement.index]! })),
    );
    return offsets;
  };
  push("pinned", orderedPinned, { variant: "card", snoozed: false, pinned: true });
  const activeStart = items.length;
  const builtFolders =
    projectFolders === null
      ? null
      : buildProjectFolderSections({
          projectFolders,
          activeThreads: orderedActive,
          startIndex: activeStart,
          selectedThreadKey: selectedRowKey,
        });
  // Where each active row starts, so folders can count the step rows drawn under a run.
  const activeOffsets = builtFolders
    ? push("active", builtFolders.visibleThreads, {
        variant: "folder",
        snoozed: false,
        pinned: false,
      })
    : push("active", orderedActive, { variant: "card", snoozed: false, pinned: false });
  const folders =
    builtFolders?.folders.map((folder) => {
      const first = folder.startIndex - activeStart;
      const startIndex = activeOffsets[first]!;
      return {
        ...folder,
        startIndex,
        rowCount: activeOffsets[first + folder.rowCount]! - startIndex,
      };
    }) ?? null;
  const workingShelfHeaderIndex = shelves.workingCount > 0 ? items.length : null;
  push(
    "working",
    shelves.visibleWorkingThreads,
    { variant: "card", snoozed: false, pinned: false },
    input.workingShelfExpanded ? partition.workingThreads : null,
  );
  const stuckShelfHeaderIndex = partition.stuckThreads.length > 0 ? items.length : null;
  push("working", visibleStuck, { variant: "card", snoozed: false, pinned: false }, null);
  const snoozedShelfHeaderIndex = shelves.snoozedCount > 0 ? items.length : null;
  push(
    "snoozed",
    shelves.visibleSnoozedThreads,
    { variant: "slim", snoozed: true, pinned: false },
    input.snoozedShelfExpanded ? partition.snoozedThreads : null,
  );
  const settledShelfHeaderIndex = shelves.settledCount > 0 ? items.length : null;
  push(
    "settled",
    shelves.renderedSettledThreads,
    { variant: "slim", snoozed: false, pinned: false },
    input.settledShelfExpanded !== false ? partition.settledThreads : null,
  );
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    projectFolders: folders,
    hiddenSettledCount: shelves.hiddenSettledCount,
    listedSettledThreads: shelves.listedSettledThreads,
    workingCount: shelves.workingCount,
    workingShelfHeaderIndex,
    stuckCount: partition.stuckThreads.length,
    stuckShelfHeaderIndex,
    snoozedCount: shelves.snoozedCount,
    snoozedShelfHeaderIndex,
    settledCount: shelves.settledCount,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt: partition.nextSnoozeWakeAt,
    contentOnlyThreadKeys: NO_CONTENT_ONLY_KEYS,
    groupHeadings,
  };
}
