import { mSource, msg, select, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  isListedThreadLineage,
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
} from "@t3tools/contracts/orchestrationV2";
import { requestOutlivesRun } from "@t3tools/shared/agentAwareness";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { sameData, sameDataIgnoring } from "./sameData.ts";
import { getShellArrayReplacementIndex } from "./shellReducer.ts";

import type { EnvironmentThreadShell, PendingSubagentRequest, ThreadStructure } from "./models.ts";
import {
  delegatedChildIsWorking,
  presentThreadShell,
  resolveThreadWorkingStartedAt,
  shellRuntime,
  threadFollowsConnection,
  threadRuntimeIsActive,
} from "./models.ts";
import type { CaptainWorker, ListedCaptain } from "./captain.ts";
import {
  threadFamilyRead,
  type ThreadFamilyAtoms,
  type ThreadFamilyRead,
} from "./threadFamilies.ts";
import { selectEnvironmentQueryData } from "./runtime.ts";
import { createListedThreadGroupsCache } from "./threadGroups.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { hasUnseenPermissionDenial } from "./threadSettled.ts";
import { hiddenThreadKeys, NO_HIDDEN_THREADS } from "./threadTagFilter.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentShellState } from "./shell.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_SCOPED_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_THREAD_INDEX: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map();
const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, never> = new Map<ThreadId, never>();
const EMPTY_SIDE_CHATS_BY_PARENT: ReadonlyMap<
  ThreadId,
  ReadonlyArray<OrchestrationV2ThreadShell>
> = new Map();
const EMPTY_THREAD_IDS: ReadonlySet<ThreadId> = new Set();
const NO_BATCHES: ReadonlyArray<ReadonlyArray<ThreadId>> = [];
const NO_ROWS_MOUNT = Atom.make(null);
const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
const EMPTY_THREAD_REFS_BY_PROJECT: ReadonlyMap<
  ProjectId,
  ReadonlyArray<ScopedThreadRef>
> = new Map();

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/**
 * Whether a thread shows under its parent rather than in thread lists: a
 * subagent, a side chat, or a task a linked environment delegated here whose parent the
 * client lists (`delegatedUnderParent`, by thread key). A task whose parent
 * the client cannot list stays in the lists, so its work is never out of reach.
 */
export function isShownUnderParent(
  ref: ScopedThreadRef,
  lineage: OrchestrationV2ThreadShell["lineage"],
  delegatedUnderParent: ReadonlySet<string>,
): boolean {
  return (
    !isListedThreadLineage(lineage) ||
    (delegatedUnderParent.size > 0 && delegatedUnderParent.has(threadKey(ref)))
  );
}

/**
 * Keys of the copies that moved threads left behind, where this client also lists a thread
 * they continue as. They are one conversation, so lists show only where it continues. A copy
 * whose continuation the client cannot list stays, and opening it follows the move, unless
 * `movedCopyKeysAtom` dropped it because the continuation was archived or deleted.
 */
export function movedThreadCopyKeys(
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id"> & {
      readonly handoff?: EnvironmentThreadShell["handoff"];
      readonly movedFrom?: EnvironmentThreadShell["movedFrom"];
    }
  >,
): ReadonlySet<string> {
  const copies = new Set<string>();
  const departed: Array<{ readonly key: string; readonly continuesAs: string }> = [];
  for (const thread of threads) {
    // A source that went offline before this client heard of the move has a copy without `handoff`.
    if (thread.movedFrom !== undefined) copies.add(threadKey(thread.movedFrom));
    if (thread.handoff?.state === "departed") {
      departed.push({
        key: threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        continuesAs: threadKey({
          environmentId: thread.handoff.environmentId,
          threadId: thread.handoff.threadId,
        }),
      });
    }
  }
  if (departed.length === 0) return copies;
  const listed = new Set(
    threads.map((thread) =>
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ),
  );
  for (const copy of departed) {
    // After a second move, the latest thread names a middle copy this client may not have.
    if (listed.has(copy.continuesAs) || copies.has(copy.continuesAs)) copies.add(copy.key);
  }
  return copies;
}

// A moved thread's subagents and side chats stay behind it, so what they delegated is left too.
function leftByMove(
  { environmentId, threadId }: ScopedThreadRef,
  threads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  continuedKeys: ReadonlySet<string>,
): boolean {
  const visited = new Set<ThreadId>();
  let current: ThreadId | null = threadId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    if (
      continuedKeys.size > 0 &&
      continuedKeys.has(threadKey({ environmentId, threadId: current }))
    )
      return true;
    const thread = threads.get(current);
    if (thread === undefined) return false;
    if (thread.handoff?.state === "departed") return true;
    current = isListedThreadLineage(thread.lineage) ? null : thread.lineage.parentThreadId;
  }
  return false;
}

// Subagents, side chats and tasks delegated from a listed parent have no list row,
// so an open one is represented by its nearest listed ancestor. A broken chain
// (missing, archived or moved parent, cycle) resolves to the thread itself, which then matches no row.
export function resolveListedAncestorThreadRef(
  ref: ScopedThreadRef,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "lineage" | "delegatedFrom" | "archivedAt" | "parentMoved"
  >[],
): ScopedThreadRef {
  const findThread = (target: ScopedThreadRef) =>
    threads.find(
      (thread) => thread.id === target.threadId && thread.environmentId === target.environmentId,
    );
  const visited = new Set<string>();
  let current = ref;
  let thread = findThread(current);
  while (thread !== undefined) {
    let parent: ScopedThreadRef;
    if (!isListedThreadLineage(thread.lineage)) {
      if (thread.lineage.parentThreadId === null) return ref;
      parent = { environmentId: thread.environmentId, threadId: thread.lineage.parentThreadId };
    } else if (thread.delegatedFrom != null) {
      parent = {
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      };
      // Mirrors delegatedUnderParent: a task whose parent is not listed keeps its own row.
      if (thread.parentMoved === true || findThread(parent)?.archivedAt !== null) return current;
    } else {
      return current;
    }
    if (visited.has(threadKey(current))) return ref;
    visited.add(threadKey(current));
    current = parent;
    thread = findThread(current);
  }
  return ref;
}

const requestOf = (thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null => {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh") return null;
  return kind === "user_input" ? "user_input" : "approval";
};

// A wait only the user can end has no card and outlives the child's run; its end wakes the child.
const waitsOnUser = (thread: OrchestrationV2ThreadShell) =>
  backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []);

/** Provider-native
    subagents ask on their parent, so they are skipped. */
export function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  if (
    (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom === undefined) ||
    isProviderNativeSubagentThread(thread)
  ) {
    return null;
  }
  return (
    (isChildRunLive(thread) || requestOutlivesRun(thread) ? requestOf(thread) : null) ??
    (waitsOnUser(thread) ? "user_input" : null)
  );
}

/** A user-only card or wait keeps its mark through roll-ups; clients see it as user_input. */
type RolledUpRequest = PendingSubagentRequest | "user_only_input";

const REQUEST_RANK = { user_input: 0, user_only_input: 1, approval: 2 } as const;

const stronger = <B extends RolledUpRequest | null>(a: RolledUpRequest | null | undefined, b: B) =>
  a == null || (b !== null && REQUEST_RANK[b] > REQUEST_RANK[a]) ? b : a;

const atOrAfter = (at: DateTime.Utc | null | undefined, since: DateTime.Utc) =>
  at != null && DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(since);

// The server wakes an idle parent for its child's question in a later commit, and again when a
// blocking wait on the child ends, unless the user stopped it. Until a run requested after the
// question ends, or a stop after it, the coordinator is still about to answer. A captain takes
// every wake into the turn it is in, so the end of that turn settles it too.
const wakeIsPending = (parent: OrchestrationV2ThreadShell, askedAt: DateTime.Utc) =>
  parent.status === "queued" ||
  !(
    atOrAfter(parent.latestRunRequestedAt, askedAt) ||
    ((parent.status === "interrupted" || parent.status === "cancelled" || parent.captain != null) &&
      atOrAfter(parent.latestRunCompletedAt, askedAt))
  );

/** Whether `parent` is still about to answer a question its child asked at `askedAt`. */
export const isAnsweringChildQuestion = (
  parent: OrchestrationV2ThreadShell,
  askedAt: DateTime.Utc,
): boolean => isChildRunLive(parent) || wakeIsPending(parent, askedAt);

const rolledUpRequest = (
  thread: OrchestrationV2ThreadShell,
  request: PendingSubagentRequest | null,
): RolledUpRequest | null =>
  request === "user_input" &&
  (thread.pendingRuntimeRequest?.userOnly === true || waitsOnUser(thread))
    ? "user_only_input"
    : request;

/** A side chat asks its user directly, so questions roll up to the parent as well as approvals. */
function sideChatRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  if (thread.lineage.sideChat !== true) return null;
  return requestOf(thread) ?? (waitsOnUser(thread) ? "user_input" : null);
}

/** A question its agent asked without waiting stays open, and answerable, after the run ends. */
const hasOpenQuestion = (thread: OrchestrationV2ThreadShell) =>
  (thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom !== undefined) &&
  thread.pendingRuntimeRequest?.kind === "user_input" &&
  thread.pendingRuntimeRequest.blocking === false;

const asksParent = (thread: OrchestrationV2ThreadShell) =>
  subagentRequest(thread) !== null || sideChatRequest(thread) !== null;

/**
 * The threads to flag for a subagent's live approval, up its
 * subagent chain and through a side chat to its parent. `delegated` are tasks this
 * environment's threads delegated to linked environments, with what each one, or its
 * own subagents, asks.
 */
export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlyArray<{
    readonly parentThreadId: ThreadId;
    readonly request: RolledUpRequest;
  }> = [],
): ReadonlyMap<ThreadId, RolledUpRequest> {
  const requests = new Map<ThreadId, RolledUpRequest>();
  let byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | undefined;
  const threadOf = (threadId: ThreadId) =>
    (byId ??= new Map(threads.map((thread) => [thread.id, thread] as const))).get(threadId);
  const flag = (firstParentId: ThreadId | null, request: RolledUpRequest, seen: Set<ThreadId>) => {
    let parentId = firstParentId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = threadOf(parentId);
      // A live coordinator can answer child questions; an idle one needs the user.
      if (request === "user_input" && (parent === undefined || isChildRunLive(parent))) return;
      requests.set(parentId, stronger(requests.get(parentId), request));
      parentId =
        parent?.lineage.relationshipToParent === "subagent" || parent?.lineage.sideChat === true
          ? parent.lineage.parentThreadId
          : null;
    }
  };
  for (const child of threads) {
    const parentId = child.lineage.parentThreadId;
    if (child.lineage.sideChat === true) {
      const request = sideChatRequest(child);
      if (parentId !== null && request !== null) {
        requests.set(parentId, stronger(requests.get(parentId), request));
      }
      continue;
    }
    if (child.lineage.relationshipToParent !== "subagent") continue;
    const own = subagentRequest(child);
    if (parentId === null || (own === null && !hasOpenQuestion(child))) continue;
    const parent = threadOf(parentId);
    const request = rolledUpRequest(child, own ?? (parent?.captain ? "user_input" : null));
    if (request === null) continue;
    const askedAt = child.pendingRuntimeRequest?.createdAt;
    if (
      request === "user_input" &&
      parent !== undefined &&
      askedAt !== undefined &&
      wakeIsPending(parent, askedAt)
    ) {
      continue;
    }
    flag(parentId, request, new Set([child.id]));
  }
  for (const task of delegated) flag(task.parentThreadId, task.request, new Set());
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}

const sameRequests = (
  left: ReadonlyMap<ThreadId, RolledUpRequest>,
  right: ReadonlyMap<ThreadId, RolledUpRequest>,
): boolean => {
  if (left.size !== right.size) return false;
  for (const [threadId, request] of right) {
    if (left.get(threadId) !== request) return false;
  }
  return true;
};

export function childThreadInputsTitle(
  children: ReadonlyArray<Pick<EnvironmentThreadShell, "hasPendingApprovals" | "lineage">>,
  resolve: M = mSource,
): string {
  const approvals = children.filter((child) => child.hasPendingApprovals).length;
  const need = approvals === 0 ? "input" : approvals === children.length ? "approval" : "you";
  const sideChats = children.filter((child) => child.lineage.sideChat === true).length;
  const kind = sideChats === children.length ? "sideChat" : sideChats === 0 ? "subagent" : "thread";
  const count = children.length;
  if (count === 1) {
    return resolve(
      msg`${select(
        { kind },
        {
          sideChat: part`${select(
            { need },
            {
              input: "Side chat needs input",
              approval: "Side chat needs approval",
              other: "Side chat needs you",
            },
          )}`,
          other: part`${select(
            { need },
            {
              input: "Subagent needs input",
              approval: "Subagent needs approval",
              other: "Subagent needs you",
            },
          )}`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${select(
      { kind },
      {
        sideChat: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} side chats need input`,
            approval: part`${{ count: String(count) }} side chats need approval`,
            other: part`${{ count: String(count) }} side chats need you`,
          },
        )}`,
        subagent: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} subagents need input`,
            approval: part`${{ count: String(count) }} subagents need approval`,
            other: part`${{ count: String(count) }} subagents need you`,
          },
        )}`,
        other: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} threads need input`,
            approval: part`${{ count: String(count) }} threads need approval`,
            other: part`${{ count: String(count) }} threads need you`,
          },
        )}`,
      },
    )}`,
  );
}

// Quiet shells hold through recorded opens (which only rank search, read from live
// shells) and, while a run streams, through timestamps, item counts and latest message.
// Only the zero crossing of the counts says whether a running thread has started. Once
// the run stops every other field counts again, so snooze wakes and failure times update.
function sameQuietThreadShell(
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
): boolean {
  return (
    previous.environmentId === next.environmentId &&
    previous.connectionPhase === next.connectionPhase &&
    previous.pendingSubagentRequest === next.pendingSubagentRequest &&
    previous.remoteWorking === next.remoteWorking &&
    previous.hasWorkingSideChat === next.hasWorkingSideChat &&
    previous.parentMoved === next.parentMoved &&
    sameQuietThread(previous.source, next.source, threadRuntimeIsActive(next.runtime))
  );
}

// Subscribe to the list once. Keeping its live rows alongside the quiet ones lets us
// skip rows whose last change was an open or a streaming tick.
function quietRows<Row>(
  source: Atom.Atom<ReadonlyArray<Row>>,
  key: (row: Row) => string,
  same: (held: Row, live: Row) => boolean,
) {
  const rows = Atom.make((get) => {
    const live = get(source);
    const previous = Option.getOrNull(get.self<{ live: typeof live; quiet: typeof live }>());
    if (!previous?.live.length) return { live, quiet: live };
    let byKey: Map<string, Row> | undefined;
    const quiet = live.map((row, index) => {
      let held = previous.quiet[index];
      if (held !== undefined && previous.live[index] === row) return held;
      // A family can insert or remove rows ahead of another family's streaming thread.
      if (held === undefined && byKey === undefined) return row;
      if (held === undefined || key(held) !== key(row)) {
        byKey ??= new Map(previous.quiet.map((item) => [key(item), item]));
        held = byKey.get(key(row));
      }
      return held !== undefined && held !== row && same(held, row) ? held : row;
    });
    return { live, quiet };
  });
  return Atom.make((get) => get(rows).quiet).pipe(Atom.withEquality(arrayElementsEqual<Row>));
}

const shellKey = (thread: EnvironmentThreadShell) =>
  threadKey({ environmentId: thread.environmentId, threadId: thread.id });

const sameQuietThreadShellAndOpens = (
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
) => sameData(previous.source.opens, next.source.opens) && sameQuietThreadShell(previous, next);

/**
 * A quiet list of its own over `source`. It starts from live rows each time a reader mounts it,
 * so a picker that opens mid-run sorts by current timestamps rather than ones the shared list held.
 * `followOpens` is for a list that ranks by recorded opens, so a pick on another client moves it.
 */
export function quietThreadShellList(
  source: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>,
  options?: { readonly followOpens?: boolean },
) {
  return quietRows(
    source,
    shellKey,
    options?.followOpens === true ? sameQuietThreadShellAndOpens : sameQuietThreadShell,
  );
}

/** The server's side of `sameQuietThreadShell`. `running`: the run of `after` is active. */
export interface ThreadWorkspace {
  readonly projectId: OrchestrationV2ThreadShell["projectId"];
  readonly worktreePath: OrchestrationV2ThreadShell["worktreePath"];
}

const QUIET_IDLE_IGNORED_KEYS: ReadonlySet<string> = new Set(["opens"]);
const QUIET_RUNNING_IGNORED_KEYS: ReadonlySet<string> = new Set([
  "opens",
  "updatedAt",
  "itemCount",
  "visibleItemCount",
  "latestVisibleMessage",
]);

export function sameQuietThread(
  before: OrchestrationV2ThreadShell,
  after: OrchestrationV2ThreadShell,
  running: boolean,
): boolean {
  if (!running) {
    return sameDataIgnoring(before, after, QUIET_IDLE_IGNORED_KEYS);
  }
  return (
    before.itemCount > 0 === after.itemCount > 0 &&
    before.visibleItemCount > 0 === after.visibleItemCount > 0 &&
    sameDataIgnoring(before, after, QUIET_RUNNING_IGNORED_KEYS)
  );
}

const threadShellIndexes = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>
>();
const presentedThreadShells = new WeakMap<
  OrchestrationV2ThreadShell,
  Map<EnvironmentId, EnvironmentThreadShell>
>();

/**
 * One thread's presented shell row from its environment's snapshot, or null while the snapshot
 * lacks it. The row keeps its identity while the source row is unchanged, whoever reads it.
 */
export function selectThreadShell(
  snapshot: OrchestrationV2ShellSnapshot | null,
  ref: ScopedThreadRef,
): EnvironmentThreadShell | null {
  if (snapshot === null) return null;
  let index = threadShellIndexes.get(snapshot.threads);
  if (index === undefined) {
    index = new Map(snapshot.threads.map((thread) => [thread.id, thread] as const));
    threadShellIndexes.set(snapshot.threads, index);
  }
  const source = index.get(ref.threadId);
  if (source === undefined) return null;
  let byEnvironment = presentedThreadShells.get(source);
  if (byEnvironment === undefined) {
    byEnvironment = new Map();
    presentedThreadShells.set(source, byEnvironment);
  }
  let row = byEnvironment.get(ref.environmentId);
  if (row === undefined) {
    row = presentThreadShell(ref.environmentId, source);
    byEnvironment.set(ref.environmentId, row);
  }
  return row;
}

export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /** Whether the environment's shell is live, and the threads it saw removed this generation. */
  readonly shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<EnvironmentShellState, "status" | "removedAt">>;
  /** The current shell generation's family read for a thread (`createThreadFamilyAtoms`). */
  readonly threadFamilyAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>;
  readonly subagentsSourceAtom?: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<ThreadStructure, "subagents"> | null>;
  /** Reads the rows an open thread needs and the shell leaves out, without its family. */
  readonly threadRows?: Pick<ThreadFamilyAtoms, "threadRowsAtom" | "mountOpenThreadRows">;
  /** Tags whose threads display lists leave out; null while the filter is off. */
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | null>;
  /** For a host that lists cached threads before it reads every config: true until it has. */
  readonly hiddenThreadTagsUnreadAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  /** The environment's Thread groups setting. While off, its threads read as having no group. */
  readonly threadGroupsEnabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Map<string, EnvironmentThreadShell>
  >();
  // The lists present every row again on each update, nearly always with the inputs of the last
  // time. Comparing those is several times cheaper than building the string key for each row.
  const lastScoped = new WeakMap<
    OrchestrationV2ThreadShell,
    {
      readonly environmentId: EnvironmentId;
      readonly request: PendingSubagentRequest | null;
      readonly remote: boolean;
      readonly sideChatWorking: boolean;
      readonly parentMoved: boolean;
      readonly connectionPhase: EnvironmentConnectionPhase | undefined;
      readonly value: EnvironmentThreadShell;
    }
  >();
  const scopedThread = (
    get: Atom.AtomContext,
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
    connectionPhase: EnvironmentConnectionPhase | undefined,
    remoteWork?: ReadonlySet<string>,
    sideChatWork?: ReadonlySet<ThreadId>,
  ): EnvironmentThreadShell => {
    const parentMoved = thread.delegatedFrom != null && delegatingParent(get, thread) === undefined;
    const request = subagentRequests.get(thread.id) ?? null;
    const remote =
      remoteWork !== undefined &&
      remoteWork.size > 0 &&
      remoteWork.has(threadKey({ environmentId, threadId: thread.id }));
    const sideChatWorking =
      sideChatWork !== undefined && sideChatWork.size > 0 && sideChatWork.has(thread.id);
    const last = lastScoped.get(thread);
    if (
      last !== undefined &&
      last.environmentId === environmentId &&
      last.request === request &&
      last.remote === remote &&
      last.sideChatWorking === sideChatWorking &&
      last.parentMoved === parentMoved &&
      last.connectionPhase === connectionPhase
    ) {
      return last.value;
    }
    const value = presentScopedThread(
      environmentId,
      thread,
      request,
      remote,
      sideChatWorking,
      parentMoved,
      connectionPhase,
    );
    lastScoped.set(thread, {
      environmentId,
      request,
      remote,
      sideChatWorking,
      parentMoved,
      connectionPhase,
      value,
    });
    return value;
  };
  const presentScopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    request: PendingSubagentRequest | null,
    remote: boolean,
    sideChatWorking: boolean,
    parentMoved: boolean,
    connectionPhase: EnvironmentConnectionPhase | undefined,
  ): EnvironmentThreadShell => {
    let byEnvironment = scopedThreads.get(thread);
    if (byEnvironment === undefined) {
      byEnvironment = new Map();
      scopedThreads.set(thread, byEnvironment);
    }
    const key = `${environmentId}:${request ?? ""}:${remote}:${sideChatWorking}:${parentMoved}`;
    let value = byEnvironment.get(key);
    if (value === undefined) {
      const shell = presentThreadShell(environmentId, thread, request);
      // Its own run, background wait, failure or unseen block outranks work it delegated
      // elsewhere and work in its side chats.
      const ownState =
        threadRuntimeIsActive(shell.runtime) ||
        shell.runtime?.status === "idle" ||
        shell.runtime?.status === "failed" ||
        hasUnseenPermissionDenial(shell);
      value = {
        ...shell,
        remoteWorking: remote && !ownState,
        ...(sideChatWorking && !ownState ? { hasWorkingSideChat: true } : {}),
        parentMoved,
      };
      byEnvironment.set(key, value);
    }
    // A reconnect flips the phase of every environment at once. Idle rows keep their
    // identity, or each flip rebuilds every list holding them once per row.
    if (connectionPhase === undefined || !threadFollowsConnection(value)) return value;
    const phasedKey = `${key}:${connectionPhase}`;
    let phased = byEnvironment.get(phasedKey);
    if (phased === undefined) {
      phased = { ...value, connectionPhase };
      byEnvironment.set(phasedKey, phased);
    }
    return phased;
  };

  // One copy for each thread, so rows keep their identity between snapshots.
  const ungrouped = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      let threads = get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS;
      if (
        !get(input.threadGroupsEnabledAtom(environmentId)) &&
        threads.some((thread) => thread.group)
      ) {
        threads = threads.map((thread) => {
          if (!thread.group) return thread;
          let copy = ungrouped.get(thread);
          if (!copy) ungrouped.set(thread, (copy = { ...thread, group: null }));
          return copy;
        });
      }
      // A family changes the list and its visibility filter together. Publish inside
      // the batch so subscribers never see new children with the old hidden keys.
      Atom.batch(() => get.setSelf(threads));
      return threads;
    }).pipe(Atom.withLabel(`environment-threads:${environmentId}`)),
  );

  // The thread a delegated task shows under and rolls up to. A move leaves the task's record on
  // the departed copy, never on the continuation, so from then on the task stands on its own.
  const delegatingParent = (get: Atom.AtomContext, thread: OrchestrationV2ThreadShell) => {
    const parent = thread.delegatedFrom;
    if (parent == null) return undefined;
    const index = get(environmentThreadIndexAtom(parent.environmentId));
    if (leftByMove(parent, index, get(continuedKeysAtom))) return undefined;
    // A captain that ends while its machine cannot reach this one leaves the claim behind. Its
    // list is gone by then, so the thread shows on its own, where the user can remove it.
    const shell = index.get(parent.threadId);
    return parent.claimId !== undefined && shell !== undefined && shell.captain == null
      ? undefined
      : parent;
  };

  // Parents with a task at work on another connected environment.
  const EMPTY_REMOTE_WORK: ReadonlySet<string> = new Set();
  let previousRemoteWork: ReadonlySet<string> = EMPTY_REMOTE_WORK;
  const remoteWorkAtom = Atom.make((get) => {
    let next: Set<string> | undefined;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (get(input.connectionPhaseAtom(environmentId)) !== "connected") continue;
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const parent = delegatingParent(get, thread);
        if (
          parent &&
          parent.environmentId !== environmentId &&
          thread.archivedAt === null &&
          delegatedChildIsWorking(thread)
        ) {
          next ??= new Set();
          next.add(threadKey(parent));
        }
      }
    }
    if (next === undefined) {
      previousRemoteWork = EMPTY_REMOTE_WORK;
      return previousRemoteWork;
    }
    if (next.size === previousRemoteWork.size) {
      let same = true;
      for (const key of next) {
        if (!previousRemoteWork.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return previousRemoteWork;
    }
    previousRemoteWork = next;
    return next;
  }).pipe(Atom.withLabel("environment-remote-work"));

  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (threads.length === 0) {
        return EMPTY_THREAD_INDEX;
      }
      const index = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        index.set(thread.id, thread);
      }
      return index;
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`)),
  );

  // Side chats by parent, built once per change for every parent's row. Without side chats
  // it stays the same empty map, so those rows do no work.
  const environmentSideChatsByParentAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<
      ThreadId,
      ReadonlyArray<OrchestrationV2ThreadShell>
    > = EMPTY_SIDE_CHATS_BY_PARENT;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.lineage.sideChat !== true &&
          threads[replacedIndex]?.lineage.sideChat !== true
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      let byParent: Map<ThreadId, OrchestrationV2ThreadShell[]> | undefined;
      for (const thread of threads) {
        const parentId = thread.lineage.parentThreadId;
        if (thread.lineage.sideChat !== true || parentId === null) continue;
        byParent ??= new Map();
        const siblings = byParent.get(parentId);
        if (siblings) siblings.push(thread);
        else byParent.set(parentId, [thread]);
      }
      if (byParent === undefined) {
        previous = EMPTY_SIDE_CHATS_BY_PARENT;
        return previous;
      }
      let sameMap = byParent.size === previous.size;
      for (const [parentId, siblings] of byParent) {
        const prior = previous.get(parentId);
        if (prior !== undefined && prior.length === siblings.length) {
          let sameSiblings = true;
          for (let index = 0; index < prior.length; index += 1) {
            if (prior[index] !== siblings[index]) {
              sameSiblings = false;
              break;
            }
          }
          if (sameSiblings) {
            byParent.set(parentId, prior as OrchestrationV2ThreadShell[]);
            continue;
          }
        }
        sameMap = false;
      }
      if (sameMap) return previous;
      previous = byParent;
      return previous;
    }).pipe(Atom.withLabel(`environment-side-chats-by-parent:${environmentId}`));
  });

  // What an environment's own subagents ask. Kept apart from the tasks other
  // environments run for it, so two environments delegating to each other
  // never read each other's totals.
  const localSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, RolledUpRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const next = pendingSubagentRequestsByThread(get(environmentThreadsAtom(environmentId)));
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-local-subagent-requests:${environmentId}`));
  });

  // Flags for environments whose threads delegated tasks, counting what each task
  // or anything it delegated on asks. Each pass settles one more hop of a chain;
  // flags only grow, so environments delegating to each other settle too.
  const EMPTY_DELEGATED_REQUESTS: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<ThreadId, RolledUpRequest>
  > = new Map();
  let previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
  const delegatedSubagentRequestsAtom = Atom.make((get) => {
    const tasksByDelegator = new Map<
      EnvironmentId,
      Array<{
        readonly runsIn: EnvironmentId;
        readonly thread: OrchestrationV2ThreadShell;
        readonly parentThreadId: ThreadId;
      }>
    >();
    for (const runsIn of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(environmentThreadsAtom(runsIn))) {
        const from = delegatingParent(get, thread);
        if (from === undefined || from.environmentId === runsIn) continue;
        const task = { runsIn, thread, parentThreadId: from.threadId };
        const tasks = tasksByDelegator.get(from.environmentId);
        if (tasks === undefined) tasksByDelegator.set(from.environmentId, [task]);
        else tasks.push(task);
      }
    }
    if (tasksByDelegator.size === 0) {
      previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
      return previousDelegatedRequests;
    }
    let flags = new Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>();
    const requestsOf = (environmentId: EnvironmentId) =>
      flags.get(environmentId) ?? get(localSubagentRequestsAtom(environmentId));
    for (let changed = true; changed;) {
      changed = false;
      const next = new Map(flags);
      for (const [environmentId, tasks] of tasksByDelegator) {
        const delegated = tasks.flatMap(({ runsIn, thread, parentThreadId }) => {
          const request = stronger(
            requestsOf(runsIn).get(thread.id),
            rolledUpRequest(thread, subagentRequest(thread)),
          );
          return request === null ? [] : [{ parentThreadId, request }];
        });
        if (delegated.length === 0) continue;
        const requests = pendingSubagentRequestsByThread(
          get(environmentThreadsAtom(environmentId)),
          delegated,
        );
        if (sameRequests(requestsOf(environmentId), requests)) continue;
        next.set(environmentId, requests);
        changed = true;
      }
      flags = next;
    }
    if (flags.size === 0) {
      previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
      return previousDelegatedRequests;
    }
    if (flags.size === previousDelegatedRequests.size) {
      let unchanged = true;
      for (const [envId, reqs] of flags) {
        const prior = previousDelegatedRequests.get(envId);
        if (prior === undefined || !sameRequests(prior, reqs)) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return previousDelegatedRequests;
    }
    previousDelegatedRequests = flags;
    return flags;
  }).pipe(Atom.withLabel("environment-delegated-subagent-requests"));

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, PendingSubagentRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const rolledUp =
        get(delegatedSubagentRequestsAtom).get(environmentId) ??
        get(localSubagentRequestsAtom(environmentId));
      if (rolledUp.size === 0) {
        previous = EMPTY_SUBAGENT_REQUESTS;
        return previous;
      }
      const next = new Map<ThreadId, PendingSubagentRequest>();
      for (const [threadId, request] of rolledUp) {
        next.set(threadId, request === "user_only_input" ? "user_input" : request);
      }
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`));
  });

  // Parents with a side chat that would sit in Working if it had a row of its own, which
  // includes one that waits on its subagents. Kept while the same parents qualify.
  const workingSideChatParentsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlySet<ThreadId> => {
      const sideChatsByParent = get(environmentSideChatsByParentAtom(environmentId));
      if (sideChatsByParent.size === 0) return EMPTY_THREAD_IDS;
      const subagentRequests = get(pendingSubagentRequestsAtom(environmentId));
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      const remote = get(remoteWorkAtom);
      const next = new Set<ThreadId>();
      for (const [parentId, sideChats] of sideChatsByParent) {
        if (
          sideChats.some(
            (thread) =>
              thread.archivedAt === null &&
              isThreadWorking(
                scopedThread(get, environmentId, thread, subagentRequests, connectionPhase, remote),
              ),
          )
        ) {
          next.add(parentId);
        }
      }
      return next;
    }).pipe(
      Atom.withEquality<ReadonlySet<ThreadId>>(
        (previous, next) =>
          previous.size === next.size && [...next].every((id) => previous.has(id)),
      ),
      Atom.withLabel(`environment-working-side-chat-parents:${environmentId}`),
    ),
  );

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      if (
        previous.length === threads.length &&
        threads.every((thread, index) => previous[index]!.threadId === thread.id)
      ) {
        return previous;
      }
      const next = threads.map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<
      ProjectId,
      ReadonlyArray<ScopedThreadRef>
    > = EMPTY_THREAD_REFS_BY_PROJECT;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id &&
          previousThreads[replacedIndex]?.projectId === threads[replacedIndex]?.projectId
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of threads) {
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
      if (grouped.size === 0) {
        previous = EMPTY_THREAD_REFS_BY_PROJECT;
        return previous;
      }
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previous.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      if (next.size === previous.size) {
        const previousEntries = previous.entries();
        let unchanged = true;
        for (const [projectId, refs] of next) {
          const priorEntry = previousEntries.next().value;
          if (priorEntry === undefined || priorEntry[0] !== projectId || priorEntry[1] !== refs) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`));
  });

  // A removed environment's snapshot outlives it while a screen still reads it.
  const environmentRemovedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const catalog = get(input.catalogValueAtom);
      return catalog.isReady && !catalog.entries.has(environmentId);
    }).pipe(Atom.withLabel(`environment-removed:${environmentId}`)),
  );

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      if (get(environmentRemovedAtom(ref.environmentId))) return null;
      const source = get(environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId) ?? null;
      return source === null
        ? null
        : scopedThread(
            get,
            ref.environmentId,
            source,
            get(pendingSubagentRequestsAtom(ref.environmentId)),
            get(input.connectionPhaseAtom(ref.environmentId)),
            get(remoteWorkAtom),
            get(workingSideChatParentsAtom(ref.environmentId)),
          );
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  // Keeps the previous shell while only recorded opens or (during a run) streaming
  // ticks changed; anything that needs live opens or counts reads threadShellAtom.
  const quietThreadShellAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadShell | null = null;
    return Atom.make((get) => {
      const next = get(threadShellAtomFamily(key));
      if (previous !== null && next !== null && sameQuietThreadShell(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-quiet-thread-shell:${key}`));
  });

  // Workspace pickers read only where the thread's files live, so runs, visits and
  // status changes leave them alone.
  const threadWorkspaceAtomFamily = Atom.family((key: string) => {
    let previous: ThreadWorkspace | null = null;
    return Atom.make((get) => {
      const shell = get(threadShellAtomFamily(key));
      if (shell === null) return (previous = null);
      if (previous?.projectId === shell.projectId && previous.worktreePath === shell.worktreePath) {
        return previous;
      }
      previous = { projectId: shell.projectId, worktreePath: shell.worktreePath };
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-workspace:${key}`));
  });

  const childrenByParentKeyAtom = Atom.make((get) => {
    const children = new Map<
      string,
      Array<{ readonly environmentId: EnvironmentId; readonly thread: OrchestrationV2ThreadShell }>
    >();
    const addChild = (
      parent: ScopedThreadRef,
      environmentId: EnvironmentId,
      thread: OrchestrationV2ThreadShell,
    ) => {
      const parentKey = threadKey(parent);
      const siblings = children.get(parentKey);
      if (siblings) siblings.push({ environmentId, thread });
      else children.set(parentKey, [{ environmentId, thread }]);
    };
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const parent = thread.lineage.parentThreadId;
        if (
          parent !== null &&
          (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true)
        ) {
          addChild({ environmentId, threadId: parent }, environmentId, thread);
        } else {
          const from = delegatingParent(get, thread);
          if (from !== undefined) addChild(from, environmentId, thread);
        }
      }
    }
    return children;
  }).pipe(Atom.withLabel("environment-children-by-parent-key"));

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript. A task
  // delegated to a linked environment is a child too, with its own subagents.
  const makeAskingThreadsFamily = (
    label: string,
    asks: (thread: OrchestrationV2ThreadShell) => boolean,
  ) => {
    const anyAsksAtom = Atom.make((get) => {
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        if (get(environmentThreadsAtom(environmentId)).some(asks)) return true;
      }
      return false;
    }).pipe(Atom.withLabel(`environment-has-${label}`));
    return Atom.family((key: string) => {
      let previous: ReadonlyArray<EnvironmentThreadShell> = [];
      return Atom.make((get) => {
        if (!get(anyAsksAtom)) {
          if (previous.length !== 0) previous = [];
          return previous;
        }
        const children = get(childrenByParentKeyAtom);
        const seen = new Set<string>([key]);
        const pending = [key];
        const next: EnvironmentThreadShell[] = [];
        for (const parent of pending) {
          for (const { environmentId, thread } of children.get(parent) ?? []) {
            const childKey = threadKey({ environmentId, threadId: thread.id });
            if (seen.has(childKey)) continue;
            seen.add(childKey);
            pending.push(childKey);
            if (asks(thread)) {
              next.push(
                scopedThread(
                  get,
                  environmentId,
                  thread,
                  get(pendingSubagentRequestsAtom(environmentId)),
                  get(input.connectionPhaseAtom(environmentId)),
                ),
              );
            }
          }
        }
        // Indicators read only ids, titles and the request, so other shell
        // updates keep the old array.
        if (
          previous.length === next.length &&
          previous.every(
            (thread, index) =>
              thread.environmentId === next[index]?.environmentId &&
              thread.id === next[index]?.id &&
              thread.title === next[index]?.title &&
              thread.source.pendingRuntimeRequest?.id ===
                next[index]?.source.pendingRuntimeRequest?.id &&
              thread.source.activityRunStatus === next[index]?.source.activityRunStatus &&
              thread.hasPendingApprovals === next[index]?.hasPendingApprovals,
          )
        ) {
          return previous;
        }
        previous = next;
        return next;
      }).pipe(Atom.withLabel(`environment-${label}:${key}`));
    });
  };
  const childThreadInputsAtomFamily = makeAskingThreadsFamily("child-thread-inputs", asksParent);
  // A captain's user sees no child thread, so a question that outlived its run counts as well.
  const captainThreadInputsAtomFamily = makeAskingThreadsFamily(
    "captain-thread-inputs",
    (thread) => asksParent(thread) || hasOpenQuestion(thread),
  );

  const captainWorkersAtomFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<CaptainWorker> = [];
    return Atom.make((get) => {
      const next: CaptainWorker[] = [];
      for (const { environmentId, thread } of get(childrenByParentKeyAtom).get(key) ?? []) {
        if (
          thread.lineage.sideChat === true ||
          thread.archivedAt !== null ||
          !delegatedChildIsWorking(thread) ||
          // Its last known state can be old news.
          get(input.connectionPhaseAtom(environmentId)) !== "connected"
        ) {
          continue;
        }
        const shell = scopedThread(
          get,
          environmentId,
          thread,
          get(pendingSubagentRequestsAtom(environmentId)),
          "connected",
        );
        next.push({
          environmentId,
          threadId: thread.id,
          since: resolveThreadWorkingStartedAt(shell),
        });
      }
      if (sameData(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`captain-workers:${key}`));
  });

  // A parent's side chats. Rows read only ids, titles and whether one needs the user, so
  // streaming updates keep the old array.
  const sideChatsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_THREAD_SHELLS;
    return Atom.make((get) => {
      const sideChats = get(environmentSideChatsByParentAtom(ref.environmentId)).get(ref.threadId);
      if (sideChats === undefined) {
        previous = EMPTY_THREAD_SHELLS;
        return previous;
      }
      const subagentRequests = get(pendingSubagentRequestsAtom(ref.environmentId));
      const next = sideChats.map((thread) =>
        scopedThread(
          get,
          ref.environmentId,
          thread,
          subagentRequests,
          get(input.connectionPhaseAtom(ref.environmentId)),
        ),
      );
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals &&
            thread.hasPendingUserInput === next[index]?.hasPendingUserInput &&
            thread.pendingGuestMessageCount === next[index]?.pendingGuestMessageCount &&
            thread.pendingSubagentRequest === next[index]?.pendingSubagentRequest,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-side-chats:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next: EnvironmentThreadShell[] = [];
      const remote = get(remoteWorkAtom);
      const seen = new Set<string>();
      for (const projectRef of projectRefs) {
        const refs =
          get(environmentThreadRefsByProjectAtom(projectRef.environmentId)).get(
            projectRef.projectId,
          ) ?? EMPTY_SCOPED_THREAD_REFS;
        if (refs.length === 0) continue;
        const threads = get(environmentThreadIndexAtom(projectRef.environmentId));
        const subagentRequests = get(pendingSubagentRequestsAtom(projectRef.environmentId));
        const connectionPhase = get(input.connectionPhaseAtom(projectRef.environmentId));
        const sideChatWork = get(workingSideChatParentsAtom(projectRef.environmentId));
        for (const ref of refs) {
          const key = threadKey(ref);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          const thread = threads.get(ref.threadId);
          if (thread !== undefined) {
            next.push(
              scopedThread(
                get,
                ref.environmentId,
                thread,
                subagentRequests,
                connectionPhase,
                remote,
                sideChatWork,
              ),
            );
          }
        }
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  const threadShellsAtom = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const next: EnvironmentThreadShell[] = [];
    const remote = get(remoteWorkAtom);
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const subagentRequests = get(pendingSubagentRequestsAtom(environmentId));
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      const sideChatWork = get(workingSideChatParentsAtom(environmentId));
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        next.push(
          scopedThread(
            get,
            environmentId,
            thread,
            subagentRequests,
            connectionPhase,
            remote,
            sideChatWork,
          ),
        );
      }
    }
    return next;
  }).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-thread-shell-list"),
  );

  // Point reads and threadShellsAtom stay complete, so code that asks whether a thread
  // exists (outboxes, drafts, removals) never mistakes a hidden thread for a missing one.
  let previousHiddenThreadKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  const hiddenThreadKeysAtom = Atom.make((get) => {
    const environments = Array.from(
      enabledEnvironmentIds(get(input.catalogValueAtom)),
      (environmentId) => ({
        environmentId,
        hiddenTags: get(input.hiddenThreadTagsAtom(environmentId)),
      }),
    );
    // Read shells only while some environment hides tags, so streaming ticks cost nothing otherwise.
    if (!environments.some((environment) => environment.hiddenTags !== null)) {
      previousHiddenThreadKeys = NO_HIDDEN_THREADS;
      return NO_HIDDEN_THREADS;
    }
    const next = hiddenThreadKeys(
      environments.map((environment) => ({
        ...environment,
        threads: get(environmentThreadsAtom(environment.environmentId)),
      })),
    );
    if (
      next.size === previousHiddenThreadKeys.size &&
      [...next].every((key) => previousHiddenThreadKeys.has(key))
    ) {
      return previousHiddenThreadKeys;
    }
    previousHiddenThreadKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-hidden-thread-keys"));

  // Navigation also leaves out what an unread config could hide. hiddenThreadKeysAtom does not: an
  // open thread or notification closes when it is hidden, and these may turn out to be visible.
  const unlistedThreadKeysAtom = Atom.make((get) => {
    const unread = input.hiddenThreadTagsUnreadAtom;
    const environments = Array.from(
      enabledEnvironmentIds(get(input.catalogValueAtom)),
      (environmentId) => ({
        environmentId,
        unread: unread !== undefined && get(unread(environmentId)),
      }),
    );
    if (!environments.some((environment) => environment.unread)) return get(hiddenThreadKeysAtom);
    return hiddenThreadKeys(
      environments.map(({ environmentId, unread }) => ({
        environmentId,
        threads: get(environmentThreadsAtom(environmentId)),
        hiddenTags: unread ? "unread" : get(input.hiddenThreadTagsAtom(environmentId)),
      })),
    );
  }).pipe(Atom.withLabel("environment-unlisted-thread-keys"));

  // A copy whose continuation is listed is left to `movedThreadCopyKeys`, which honours scopes.
  // Shells leave out older settled threads, so a missing continuation hides its copy only while
  // the destination is live and either removed it this generation or reads its family without
  // it. Otherwise the copy stays listed, so the conversation stays reachable.
  const continuationGoneAtom = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get) => {
      const shell = get(input.shellStateAtom(environmentId));
      if (shell.status !== "live") return false;
      if (shell.removedAt.has(threadId)) return true;
      const family = get(input.threadFamilyAtom(environmentId, threadId));
      return (
        !family.waiting &&
        AsyncResult.isSuccess(family) &&
        !family.value.threads.some((thread) => thread.id === threadId)
      );
    });
  });
  let previousMovedCopyKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  const movedCopyKeysAtom = Atom.make((get) => {
    const next = new Set<string>();
    const enabled = new Set(enabledEnvironmentIds(get(input.catalogValueAtom)));
    const moved: Array<{
      readonly environmentId: EnvironmentId;
      readonly thread: OrchestrationV2ThreadShell;
    }> = [];
    for (const environmentId of enabled) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const handoff = thread.handoff;
        if (handoff?.state !== "departed" && thread.movedFrom === undefined) continue;
        moved.push({ environmentId, thread });
        if (
          handoff?.state === "departed" &&
          enabled.has(handoff.environmentId) &&
          !get(environmentThreadIndexAtom(handoff.environmentId)).has(handoff.threadId) &&
          get(continuationGoneAtom(threadKey(handoff)))
        ) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    if (next.size > 0) {
      const earlierCopies = new Map<string, string[]>();
      const link = (key: string, earlier: string) => {
        const copies = earlierCopies.get(key);
        if (copies === undefined) earlierCopies.set(key, [earlier]);
        else copies.push(earlier);
      };
      for (const { environmentId, thread } of moved) {
        const { handoff, movedFrom } = thread;
        const key = threadKey({ environmentId, threadId: thread.id });
        // Either end may lack its half: a stale source has no `handoff`, an older server no `movedFrom`.
        if (movedFrom !== undefined) link(key, threadKey(movedFrom));
        if (handoff?.state === "departed") link(threadKey(handoff), key);
      }
      // A Set's iteration also visits keys added during it, so this walks back through every move.
      for (const key of next) {
        for (const earlier of earlierCopies.get(key) ?? []) next.add(earlier);
      }
    }
    if (
      next.size === previousMovedCopyKeys.size &&
      [...next].every((key) => previousMovedCopyKeys.has(key))
    ) {
      return previousMovedCopyKeys;
    }
    previousMovedCopyKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-moved-copy-keys"));

  // Threads a continuation names as its source, whose own copy may not say it departed. What hides
  // a continuation hides that copy too, except archiving it, which lists the copy again.
  const continuedKeysAtom = Atom.make((get): ReadonlySet<string> => {
    const next = new Set<string>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        if (thread.movedFrom === undefined || thread.archivedAt !== null) continue;
        next.add(threadKey(thread.movedFrom));
      }
    }
    return next;
  }).pipe(
    Atom.withEquality<ReadonlySet<string>>(
      (previous, next) =>
        previous.size === next.size && [...next].every((key) => previous.has(key)),
    ),
    Atom.withLabel("environment-continued-thread-keys"),
  );

  const anyEnvironmentHidingAtom = Atom.make((get) =>
    Array.from(enabledEnvironmentIds(get(input.catalogValueAtom))).some(
      (environmentId) => get(input.hiddenThreadTagsAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel("environment-any-hiding-thread-tags"));

  /**
   * threadShellsAtom without the threads the tag filter hides or moved copies whose continuation
   * was archived or deleted, for pickers and palettes.
   */
  const visibleThreadShellsAtom = Atom.make((get) => {
    const threads = get(threadShellsAtom);
    const hidden = get(hiddenThreadKeysAtom);
    const movedCopies = get(movedCopyKeysAtom);
    if (hidden.size === 0 && movedCopies.size === 0) return threads;
    return threads.filter((thread) => {
      const key = shellKey(thread);
      return !hidden.has(key) && !movedCopies.has(key);
    });
  }).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-visible-thread-shell-list"),
  );

  const quietThreadShellsAtom = quietRows(
    visibleThreadShellsAtom,
    shellKey,
    sameQuietThreadShell,
  ).pipe(Atom.withLabel("environment-quiet-thread-shell-list"));

  let previousDelegatedUnderParent: ReadonlySet<string> = new Set();
  const delegatedUnderParentAtom = Atom.make((get) => {
    const environmentIds = new Set(enabledEnvironmentIds(get(input.catalogValueAtom)));
    const next = new Set<string>();
    for (const environmentId of environmentIds) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const parent = delegatingParent(get, thread);
        if (
          parent !== undefined &&
          environmentIds.has(parent.environmentId) &&
          // An archived parent leaves navigation; its task there stays listed on its own.
          get(environmentThreadIndexAtom(parent.environmentId)).get(parent.threadId)?.archivedAt ===
            null
        ) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    if (
      next.size === previousDelegatedUnderParent.size &&
      [...next].every((key) => previousDelegatedUnderParent.has(key))
    ) {
      return previousDelegatedUnderParent;
    }
    previousDelegatedUnderParent = next;
    return next;
  }).pipe(Atom.withLabel("environment-delegated-under-parent"));

  // Lists that arrange threads read navigationThreadShellsAtom; search paths read
  // liveNavigationThreadShellsAtom so open recency stays current while searching.
  const liveNavigationThreadShellsAtom = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const next: EnvironmentThreadShell[] = [];
    const underParent = get(delegatedUnderParentAtom);
    const hidden = get(unlistedThreadKeysAtom);
    const liveDestinationCopies = get(movedCopyKeysAtom);
    const remote = get(remoteWorkAtom);
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const subagentRequests = get(pendingSubagentRequestsAtom(environmentId));
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      const sideChatWork = get(workingSideChatParentsAtom(environmentId));
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        if (
          thread.archivedAt !== null ||
          isShownUnderParent({ environmentId, threadId: thread.id }, thread.lineage, underParent) ||
          (hidden.size > 0 && hidden.has(threadKey({ environmentId, threadId: thread.id }))) ||
          (liveDestinationCopies.size > 0 &&
            liveDestinationCopies.has(threadKey({ environmentId, threadId: thread.id })))
        ) {
          continue;
        }
        next.push(
          scopedThread(
            get,
            environmentId,
            thread,
            subagentRequests,
            connectionPhase,
            remote,
            sideChatWork,
          ),
        );
      }
    }
    const movedCopies = movedThreadCopyKeys(next);
    if (movedCopies.size > 0) {
      const listed = next.filter(
        (thread) =>
          !movedCopies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
      );
      next.length = 0;
      next.push(...listed);
    }
    return next;
  }).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-live-navigation-thread-shells"),
  );

  const navigationThreadShellsAtom = quietRows(
    liveNavigationThreadShellsAtom,
    shellKey,
    sameQuietThreadShell,
  ).pipe(Atom.withLabel("environment-navigation-thread-shells"));

  // Hidden members (including older subagents with a group) must not keep a settled group in pickers.
  const readListedGroups = createListedThreadGroupsCache();
  const listedThreadGroupsAtom = Atom.make((get) =>
    readListedGroups(get(navigationThreadShellsAtom)),
  );

  /** Every captain in the lists, the newest first. Their activity changes neither names nor order. */
  const listedCaptainsAtom = Atom.make((get): ReadonlyArray<ListedCaptain> => {
    const captains = get(navigationThreadShellsAtom).filter(
      (thread) =>
        thread.captain != null &&
        thread.archivedAt === null &&
        thread.settledOverride !== "settled",
    );
    return captains
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(({ environmentId, id, title }) => ({ environmentId, id, title }));
  }).pipe(
    Atom.withEquality(
      (left: ReadonlyArray<ListedCaptain>, right: ReadonlyArray<ListedCaptain>) =>
        left.length === right.length &&
        left.every((captain, index) => {
          const other = right[index]!;
          return (
            captain.id === other.id &&
            captain.environmentId === other.environmentId &&
            captain.title === other.title
          );
        }),
    ),
  );

  // Quiet subagent children grouped by parent thread; suppresses streaming ticks on running subagents.
  const subagentChildrenByParentAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    const quietThreads = quietRows(
      environmentThreadsAtom(environmentId),
      (thread) => thread.id,
      (before, after) => sameQuietThread(before, after, threadRuntimeIsActive(shellRuntime(after))),
    );
    const grouped = Atom.make((get) => {
      const next = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of get(quietThreads)) {
        if (thread.lineage.relationshipToParent !== "subagent") continue;
        if (thread.lineage.sideChat === true) continue;
        const parentId = thread.lineage.parentThreadId;
        if (parentId === null || parentId === thread.id) continue;
        const existing = next.get(parentId);
        if (existing) existing.push(thread);
        else next.set(parentId, [thread]);
      }
      return next;
    });
    return Atom.withEquality(grouped, (previous, next) => {
      if (next.size !== previous.size) return false;
      for (const [parentId, children] of next) {
        const prevChildren = previous.get(parentId);
        if (prevChildren === undefined || !arrayElementsEqual(prevChildren, children)) return false;
      }
      return true;
    }).pipe(Atom.withLabel(`environment-subagent-children-by-parent:${environmentId}`));
  });

  // Descendant subagent shells under a thread (direct children and nested sub-subagents).
  const descendantSubagentsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const childrenByParent = get(subagentChildrenByParentAtomFamily(ref.environmentId));
      if (!childrenByParent.has(ref.threadId)) return EMPTY_THREADS;
      const seen = new Set<ThreadId>([ref.threadId]);
      const queue: ThreadId[] = [ref.threadId];
      const next: OrchestrationV2ThreadShell[] = [];
      for (const parentId of queue) {
        for (const child of childrenByParent.get(parentId) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          next.push(child);
          queue.push(child.id);
        }
      }
      return next;
    }).pipe(
      Atom.withEquality(arrayElementsEqual<OrchestrationV2ThreadShell>),
      Atom.withLabel(`environment-descendant-subagents:${key}`),
    );
  });

  const removalsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.shellStateAtom(environmentId)).removedAt),
  );

  // A replacement family can lag parent detail. Remember only children already known to be
  // missing, so new children that finished offline can show before the family catches up.
  const excludedSubagentIdsFamily = (
    readState: (get: Atom.AtomContext, ref: ScopedThreadRef) => ThreadFamilyRead,
  ) =>
    Atom.family((key: string) => {
      const ref = parseThreadKey(key);
      return Atom.make((get): ReadonlySet<ThreadId> | null => {
        if (!input.subagentsSourceAtom || get(environmentRemovedAtom(ref.environmentId)))
          return null;
        const read = readState(get, ref);
        const previous = Option.getOrNull(get.self<ReadonlySet<ThreadId> | null>());
        const removals = read === "settled" ? null : get(removalsAtom(ref.environmentId));
        const source = get(input.subagentsSourceAtom(ref));
        if (!source?.subagents.length) return read === "settled" ? null : previous;
        const present = new Set(get(descendantSubagentsAtomFamily(key)).map((shell) => shell.id));
        const excluded = new Set<ThreadId>();
        for (const { childThreadId, status } of source.subagents) {
          if (
            childThreadId !== null &&
            (removals === null || removals.has(childThreadId) || previous?.has(childThreadId)) &&
            !present.has(childThreadId) &&
            !isOrchestrationV2WorkActive(status)
          ) {
            excluded.add(childThreadId);
          }
        }
        return excluded.size > 0 ? excluded : null;
      }).pipe(Atom.setIdleTTL(0));
    });
  const excludedSubagentIds = excludedSubagentIdsFamily((get, ref) =>
    threadFamilyRead(get(input.threadFamilyAtom(ref.environmentId, ref.threadId))),
  );

  const shellLoadedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.snapshotAtom(environmentId)) !== null),
  );
  // The open thread, the threads it was forked or started from, and its loaded finished agents, as
  // far as the shell leaves them out. Each batch is one read. Ids stay in their batch: dropping one once its row is merged in would
  // release that row again.
  const openThreadBatches = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<ReadonlyArray<ThreadId>> => {
      const batches = Option.getOrElse(
        get.self<ReadonlyArray<ReadonlyArray<ThreadId>>>(),
        () => NO_BATCHES,
      );
      if (!get(shellLoadedAtom(ref.environmentId))) return batches;
      const index = get(environmentThreadIndexAtom(ref.environmentId));
      const removed = get(removalsAtom(ref.environmentId));
      const source = input.subagentsSourceAtom ? get(input.subagentsSourceAtom(ref)) : null;
      const missing = new Set<ThreadId>();
      const add = (id: ThreadId) => {
        if (index.has(id) || removed.has(id) || batches.some((batch) => batch.includes(id))) return;
        missing.add(id);
      };
      const walked = new Set<ThreadId>();
      let current: ThreadId | null = ref.threadId;
      while (current !== null && !walked.has(current)) {
        walked.add(current);
        add(current);
        current = index.get(current)?.lineage.parentThreadId ?? null;
      }
      for (const { childThreadId, status } of source?.subagents ?? []) {
        if (childThreadId !== null && !isOrchestrationV2WorkActive(status)) add(childThreadId);
      }
      return missing.size === 0 ? batches : [...batches, [...missing]];
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-open-thread-missing:${key}`));
  });
  const openThreadReads = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) =>
      input.threadRows === undefined
        ? []
        : get(openThreadBatches(key)).map((ids) =>
            get(input.threadRows!.threadRowsAtom(ref.environmentId, ref.threadId, ids)),
          ),
    ).pipe(Atom.setIdleTTL(0));
  });
  const openThreadRowsMount = Atom.family((key: string) => {
    const rows = Atom.make((get) => {
      const reads = get(openThreadReads(key));
      const rows = reads.flatMap((read) => selectEnvironmentQueryData(read) ?? []);
      return rows.length === 0 && reads.length > 0 ? null : rows;
    }).pipe(Atom.setIdleTTL(0));
    return Atom.make((get) => {
      const release = input.threadRows?.mountOpenThreadRows(
        get.registry,
        parseThreadKey(key),
        rows,
      );
      if (release) get.addFinalizer(release);
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-open-thread-rows:${key}`));
  });
  const excludedOpenSubagentIds = excludedSubagentIdsFamily((get, ref) => {
    const states = get(openThreadReads(threadKey(ref))).map(threadFamilyRead);
    return states.includes("pending")
      ? "pending"
      : states.includes("failed")
        ? "failed"
        : "settled";
  });

  return {
    /** Needs the whole family, for a view that lists it. */
    excludedSubagentIdsAtom: (ref: ScopedThreadRef) => excludedSubagentIds(threadKey(ref)),
    /** As `excludedSubagentIdsAtom`, from the rows `openThreadRowsAtom` reads. */
    excludedOpenSubagentIdsAtom: (ref: ScopedThreadRef) => excludedOpenSubagentIds(threadKey(ref)),
    /**
     * While mounted, an open thread's own row, its ancestors' and its loaded agents' are in the
     * rows even when the shell leaves them out (`useAtomMount`).
     */
    openThreadRowsAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? NO_ROWS_MOUNT : openThreadRowsMount(threadKey(ref)),
    environmentThreadsAtom,
    environmentThreadIndexAtom,
    environmentThreadRefsAtom,
    environmentThreadRefsByProjectAtom,
    threadRefsAtom,
    threadShellsAtom,
    visibleThreadShellsAtom,
    hiddenThreadKeysAtom,
    anyEnvironmentHidingAtom,
    quietThreadShellsAtom,
    liveNavigationThreadShellsAtom,
    navigationThreadShellsAtom,
    listedThreadGroupsAtom,
    listedCaptainsAtom,
    delegatedUnderParentAtom,
    pendingSubagentRequestsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    quietThreadShellAtom: (ref: ScopedThreadRef) => quietThreadShellAtomFamily(threadKey(ref)),
    threadWorkspaceAtom: (ref: ScopedThreadRef) => threadWorkspaceAtomFamily(threadKey(ref)),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
    /** The threads a captain runs that ask for something, also when their own run is over. */
    captainThreadInputsAtom: (ref: ScopedThreadRef) =>
      captainThreadInputsAtomFamily(threadKey(ref)),
    captainWorkersAtom: (ref: ScopedThreadRef) => captainWorkersAtomFamily(threadKey(ref)),
    descendantSubagentsAtom: (ref: ScopedThreadRef) =>
      descendantSubagentsAtomFamily(threadKey(ref)),
    sideChatsAtom: (ref: ScopedThreadRef) => sideChatsAtomFamily(threadKey(ref)),
  };
}
