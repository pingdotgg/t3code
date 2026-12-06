import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import {
  isPipelineGroupActive,
  livePipelineRunOf,
  nestPipelineSteps,
  pipelineHasStuckStep,
  pipelineParentsOfSteps,
  pipelineStepsOfParents,
  threadBackgroundWait,
  type PipelineLiveRuns,
  type PipelineNestable,
  type PipelineStepWait,
} from "./pipelineNesting.ts";
import {
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "./threadInbox.ts";
import { sortActiveThreadsByOrderKey, sortPinnedThreadsByOrderKey } from "./threadSort.ts";
import {
  filterVisibleThreadListThreads,
  partitionThreadList,
  type PartitionableThread,
  type PartitionThreadListInput,
  type ThreadListPartition,
} from "./threadList.ts";

type PipelineListThread = PartitionableThread &
  PipelineNestable &
  Parameters<typeof threadBackgroundWait>[0] & {
    readonly projectId: string;
  };

export interface PipelineThreadListPartition<T> extends ThreadListPartition<T> {
  /** Threads and runs whose background work outlived the environment's threshold. */
  readonly stuckThreads: readonly T[];
  /** Steps by their parent's key; the section lists hold only the parent. */
  readonly stepsByParentKey: ReadonlyMap<string, readonly T[]>;
  readonly parentKeyByStepKey: ReadonlyMap<string, string>;
  readonly waitOf: (thread: T) => PipelineStepWait | null;
}

function keyOf(thread: PipelineNestable): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

/**
 * `partitionThreadList` with pipeline runs as one entry: a run's steps follow their
 * parent into its section and nest under it, the group counts as working while a
 * step does, and runs or threads whose background work stalled move to their own list.
 */
export function partitionPipelineThreadList<T extends PipelineListThread>(
  input: PartitionThreadListInput<T> & {
    readonly liveRuns?: PipelineLiveRuns | undefined;
    /** A thread's pending background work; `possibly_stuck` moves it, or its run, to the stuck list. */
    readonly waitOf?: ((thread: T) => PipelineStepWait | null) | undefined;
  },
): PipelineThreadListPartition<T> {
  const visible = filterVisibleThreadListThreads(input.threads, input);
  const parentOfStep = pipelineParentsOfSteps(visible);
  const stepsOfParent = pipelineStepsOfParents(visible, parentOfStep);
  const waitOf = input.waitOf ?? ((thread: T) => threadBackgroundWait(thread));
  const isWorking = input.isWorking ?? isThreadWorking;
  const partition = partitionThreadList({
    ...input,
    threads:
      parentOfStep.size === 0
        ? input.threads
        : input.threads.filter((thread) => !parentOfStep.has(keyOf(thread))),
    isWorking: (thread) => isPipelineGroupActive(thread, stepsOfParent, isWorking, input.liveRuns),
  });

  const isStuck = (thread: T) =>
    waitOf(thread) === "possibly_stuck" ||
    pipelineHasStuckStep(
      livePipelineRunOf(input.liveRuns, thread),
      stepsOfParent.get(keyOf(thread)) ?? [],
      waitOf,
    );
  const stuck: T[] = [];
  const unstuck = (threads: readonly T[]) =>
    threads.filter((thread) => {
      if (!isStuck(thread)) return true;
      stuck.push(thread);
      return false;
    });
  const active = unstuck(partition.activeThreads);
  const working = unstuck(partition.workingThreads);

  const withSteps = (threads: readonly T[]) =>
    parentOfStep.size === 0
      ? threads
      : threads.flatMap((thread) => [thread, ...(stepsOfParent.get(keyOf(thread)) ?? [])]);
  // Busy lists sort steps with everything else, so a fresh step lifts its run.
  const bySend = (threads: readonly T[]) => sortWorkingThreadsBySend(withSteps(threads));
  // Hand-placed parents keep their place; the rest sit where the newest of their run sorts.
  const nestedPinned = nestPipelineSteps(
    sortPinnedThreadsByOrderKey(withSteps(partition.pinnedThreads)),
    {
      anchored: (parent) => parent.pinOrderKey != null,
    },
  );
  const nestedActive = input.sortActiveBySend
    ? nestPipelineSteps(bySend(active))
    : input.workingShelfEnabled === true
      ? nestPipelineSteps(sortInboxThreadsByReturn(withSteps(active), input.inboxReturnAt))
      : nestPipelineSteps(sortActiveThreadsByOrderKey(withSteps(active)), {
          anchored: (parent) => parent.activeOrderKey != null,
        });
  const nestedWorking = nestPipelineSteps(bySend(working));
  const nestedStuck = nestPipelineSteps(bySend(stuck));
  const nestedSnoozed = nestPipelineSteps(withSteps(partition.snoozedThreads), {
    anchored: () => true,
  });
  const nestedSettled = nestPipelineSteps(withSteps(partition.settledThreads), {
    anchored: () => true,
  });
  const stepsByParentKey = new Map([
    ...nestedPinned.stepsByParentKey,
    ...nestedActive.stepsByParentKey,
    ...nestedWorking.stepsByParentKey,
    ...nestedStuck.stepsByParentKey,
    ...nestedSnoozed.stepsByParentKey,
    ...nestedSettled.stepsByParentKey,
  ]);
  const parentKeyByStepKey = new Map<string, string>();
  for (const [parentKey, steps] of stepsByParentKey) {
    for (const step of steps) parentKeyByStepKey.set(keyOf(step), parentKey);
  }
  const sections = [
    nestedPinned.rows,
    nestedActive.rows,
    nestedWorking.rows,
    nestedStuck.rows,
    nestedSnoozed.rows,
    nestedSettled.rows,
  ];
  return {
    ...partition,
    visibleThreads: visible,
    pinnedThreads: nestedPinned.rows,
    activeThreads: nestedActive.rows,
    workingThreads: nestedWorking.rows,
    stuckThreads: nestedStuck.rows,
    snoozedThreads: nestedSnoozed.rows,
    settledThreads: nestedSettled.rows,
    searchableThreads: sections.flatMap(withSteps),
    stepsByParentKey,
    parentKeyByStepKey,
    waitOf,
  };
}
