import { mSource, msg, select, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { sameData, sameDataIgnoring } from "./sameData.ts";
import {
  getShellArrayReplacementIndex,
  getThreadShellById,
  getThreadShellIndexById,
  replaceShellArrayItem,
  replaceThreadShellAt,
} from "./shellReducer.ts";

import type { EnvironmentThreadShell, PendingSubagentRequest } from "./models.ts";
import {
  delegatedChildIsWorking,
  presentThreadShell,
  shellRuntime,
  threadFollowsConnection,
  threadRuntimeIsActive,
} from "./models.ts";
import { createListedThreadGroupsCache } from "./threadGroups.ts";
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
 * Keys of the copies that moved threads left behind, where this client also lists the thread
 * they continue as. The two are one conversation, so lists show only where it continues. A copy
 * whose continuation the client cannot list stays, and opening it follows the move, unless
 * `movedCopyKeysAtom` dropped it because the continuation was archived or deleted.
 */
export function movedThreadCopyKeys(
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id"> & {
      readonly handoff?: EnvironmentThreadShell["handoff"];
    }
  >,
): ReadonlySet<string> {
  const departed: Array<{ readonly key: string; readonly continuesAs: string }> = [];
  for (const thread of threads) {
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
  if (departed.length === 0) return new Set();
  const listed = new Set(
    threads.map((thread) =>
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ),
  );
  return new Set(departed.flatMap((copy) => (listed.has(copy.continuesAs) ? [copy.key] : [])));
}

// Subagents, side chats and tasks delegated from a listed parent have no list row,
// so an open one is represented by its nearest listed ancestor. A broken chain
// (missing or archived parent, cycle) resolves to the thread itself, which then matches no row.
export function resolveListedAncestorThreadRef(
  ref: ScopedThreadRef,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "lineage" | "delegatedFrom" | "archivedAt"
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
      if (findThread(parent)?.archivedAt !== null) return current;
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
  // A link card still asks the user after the run that posted it ends.
  return (
    (isChildRunLive(thread) || thread.pendingRuntimeRequest?.userOnly === true
      ? requestOf(thread)
      : null) ?? (waitsOnUser(thread) ? "user_input" : null)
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
// question ends, or a stop after it, the coordinator is still about to answer.
const wakeIsPending = (parent: OrchestrationV2ThreadShell, askedAt: DateTime.Utc) =>
  parent.status === "queued" ||
  !(
    atOrAfter(parent.latestRunRequestedAt, askedAt) ||
    ((parent.status === "interrupted" || parent.status === "cancelled") &&
      atOrAfter(parent.latestRunCompletedAt, askedAt))
  );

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
    const request = rolledUpRequest(child, subagentRequest(child));
    if (request === null) continue;
    const parent = parentId === null ? undefined : threadOf(parentId);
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
    const replacedIndex = getShellArrayReplacementIndex(previous.live, live);
    if (replacedIndex !== undefined) {
      const liveRow = live[replacedIndex]!;
      const held = previous.quiet[replacedIndex];
      if (held !== undefined && key(held) === key(liveRow)) {
        if (held === liveRow || same(held, liveRow)) {
          return { live, quiet: previous.quiet };
        }
        return {
          live,
          quiet: replaceShellArrayItem(previous.quiet, replacedIndex, liveRow),
        };
      }
    }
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

function createEnvThreadsTracker() {
  let previousEnvs: ReadonlyArray<EnvironmentId> | undefined;
  const previousThreads: Array<ReadonlyArray<OrchestrationV2ThreadShell>> = [];
  const currentThreads: Array<ReadonlyArray<OrchestrationV2ThreadShell>> = [];
  const diff: {
    kind: "unchanged" | "replaced" | "changed";
    slot: number;
    environmentId: EnvironmentId | undefined;
    previous: OrchestrationV2ThreadShell | undefined;
    next: OrchestrationV2ThreadShell | undefined;
  } = {
    kind: "changed",
    slot: -1,
    environmentId: undefined,
    previous: undefined,
    next: undefined,
  };
  const clearDiff = () => {
    diff.slot = -1;
    diff.environmentId = undefined;
    diff.previous = undefined;
    diff.next = undefined;
  };
  return {
    read(
      envIds: ReadonlyArray<EnvironmentId>,
      readThreads: (environmentId: EnvironmentId) => ReadonlyArray<OrchestrationV2ThreadShell>,
    ) {
      const sameEnvs = previousEnvs === envIds && previousThreads.length === envIds.length;
      let changedCount = 0;
      let changedSlot = -1;
      for (let i = 0; i < envIds.length; i += 1) {
        const next = readThreads(envIds[i]!);
        currentThreads[i] = next;
        if (sameEnvs && previousThreads[i] !== next) {
          changedCount += 1;
          changedSlot = i;
        }
      }
      currentThreads.length = envIds.length;
      if (sameEnvs && changedCount === 0) {
        diff.kind = "unchanged";
        clearDiff();
        return diff;
      }
      if (sameEnvs && changedCount === 1) {
        const prev = previousThreads[changedSlot]!;
        const next = currentThreads[changedSlot]!;
        const index = getShellArrayReplacementIndex(prev, next);
        if (index !== undefined) {
          const prevThread = prev[index];
          const nextThread = next[index];
          if (prevThread !== undefined && nextThread !== undefined) {
            diff.kind = "replaced";
            diff.slot = changedSlot;
            diff.environmentId = envIds[changedSlot]!;
            diff.previous = prevThread;
            diff.next = nextThread;
            return diff;
          }
        }
      }
      diff.kind = "changed";
      clearDiff();
      return diff;
    },
    acceptReplacement() {
      if (diff.slot >= 0) {
        previousThreads[diff.slot] = currentThreads[diff.slot]!;
      }
      clearDiff();
    },
    commit(envIds: ReadonlyArray<EnvironmentId>) {
      previousEnvs = envIds;
      previousThreads.length = envIds.length;
      for (let i = 0; i < envIds.length; i += 1) {
        previousThreads[i] = currentThreads[i]!;
      }
      clearDiff();
    },
    threadsAt(index: number): ReadonlyArray<OrchestrationV2ThreadShell> {
      return currentThreads[index]!;
    },
  };
}

function createScopedListEnvTracker() {
  let previousEnvs: ReadonlyArray<EnvironmentId> | undefined;
  const previousRequests: Array<ReadonlyMap<ThreadId, PendingSubagentRequest>> = [];
  const previousPhases: Array<EnvironmentConnectionPhase | undefined> = [];
  const previousThreads: Array<ReadonlyArray<OrchestrationV2ThreadShell>> = [];
  const currentRequests: Array<ReadonlyMap<ThreadId, PendingSubagentRequest>> = [];
  const currentPhases: Array<EnvironmentConnectionPhase | undefined> = [];
  const currentThreads: Array<ReadonlyArray<OrchestrationV2ThreadShell>> = [];
  const diff: {
    kind: "unchanged" | "replaced" | "changed";
    slot: number;
    replacedIndex: number;
    environmentId: EnvironmentId | undefined;
    previous: OrchestrationV2ThreadShell | undefined;
    next: OrchestrationV2ThreadShell | undefined;
  } = {
    kind: "changed",
    slot: -1,
    replacedIndex: -1,
    environmentId: undefined,
    previous: undefined,
    next: undefined,
  };
  const clearDiff = () => {
    diff.slot = -1;
    diff.replacedIndex = -1;
    diff.environmentId = undefined;
    diff.previous = undefined;
    diff.next = undefined;
  };
  return {
    read(
      envIds: ReadonlyArray<EnvironmentId>,
      allowFastPath: boolean,
      readRequests: (environmentId: EnvironmentId) => ReadonlyMap<ThreadId, PendingSubagentRequest>,
      readPhase: (environmentId: EnvironmentId) => EnvironmentConnectionPhase | undefined,
      readThreads: (environmentId: EnvironmentId) => ReadonlyArray<OrchestrationV2ThreadShell>,
    ) {
      let canFastPath =
        allowFastPath && previousEnvs === envIds && previousThreads.length === envIds.length;
      let changedSlot = -1;
      let changedCount = 0;
      for (let i = 0; i < envIds.length; i += 1) {
        const environmentId = envIds[i]!;
        const subagentRequests = readRequests(environmentId);
        const connectionPhase = readPhase(environmentId);
        const threads = readThreads(environmentId);
        currentRequests[i] = subagentRequests;
        currentPhases[i] = connectionPhase;
        currentThreads[i] = threads;
        if (canFastPath) {
          if (previousRequests[i] !== subagentRequests || previousPhases[i] !== connectionPhase) {
            canFastPath = false;
          } else if (previousThreads[i] !== threads) {
            changedSlot = i;
            changedCount += 1;
            if (changedCount > 1) canFastPath = false;
          }
        }
      }
      currentRequests.length = envIds.length;
      currentPhases.length = envIds.length;
      currentThreads.length = envIds.length;
      if (canFastPath) {
        if (changedCount === 0) {
          diff.kind = "unchanged";
          clearDiff();
          return diff;
        }
        const prevThreads = previousThreads[changedSlot]!;
        const nextThreads = currentThreads[changedSlot]!;
        const replacedIndex = getShellArrayReplacementIndex(prevThreads, nextThreads);
        if (replacedIndex !== undefined) {
          diff.kind = "replaced";
          diff.slot = changedSlot;
          diff.replacedIndex = replacedIndex;
          diff.environmentId = envIds[changedSlot]!;
          diff.previous = prevThreads[replacedIndex]!;
          diff.next = nextThreads[replacedIndex]!;
          return diff;
        }
      }
      diff.kind = "changed";
      clearDiff();
      return diff;
    },
    acceptReplacement() {
      if (diff.slot >= 0) previousThreads[diff.slot] = currentThreads[diff.slot]!;
      clearDiff();
    },
    commit(envIds: ReadonlyArray<EnvironmentId>) {
      previousEnvs = envIds;
      previousRequests.length = envIds.length;
      previousPhases.length = envIds.length;
      previousThreads.length = envIds.length;
      for (let i = 0; i < envIds.length; i += 1) {
        previousRequests[i] = currentRequests[i]!;
        previousPhases[i] = currentPhases[i];
        previousThreads[i] = currentThreads[i]!;
      }
      clearDiff();
    },
    requestsAt: (index: number) => currentRequests[index]!,
    phaseAt: (index: number) => currentPhases[index],
    threadsAt: (index: number) => currentThreads[index]!,
  };
}

function reconcileQuietShells(
  previousQuiet: ReadonlyArray<EnvironmentThreadShell>,
  live: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (previousQuiet.length === 0) return live;
  let byKey: Map<string, EnvironmentThreadShell> | undefined;
  let changed = live.length !== previousQuiet.length;
  const quiet = new Array<EnvironmentThreadShell>(live.length);
  for (let index = 0; index < live.length; index += 1) {
    const row = live[index]!;
    let held = previousQuiet[index];
    if (held === undefined || held.id !== row.id || held.environmentId !== row.environmentId) {
      if (byKey === undefined) {
        byKey = new Map();
        for (let i = 0; i < previousQuiet.length; i += 1) {
          const item = previousQuiet[i]!;
          byKey.set(shellKey(item), item);
        }
      }
      held = byKey.get(shellKey(row));
    }
    const kept =
      held !== undefined && (held === row || sameQuietThreadShell(held, row)) ? held : row;
    quiet[index] = kept;
    if (!changed && kept !== previousQuiet[index]) changed = true;
  }
  return changed ? quiet : previousQuiet;
}

function sameSubagentRequestFields(
  previous: OrchestrationV2ThreadShell,
  next: OrchestrationV2ThreadShell,
): boolean {
  return (
    previous.id === next.id &&
    previous.lineage.parentThreadId === next.lineage.parentThreadId &&
    previous.lineage.relationshipToParent === next.lineage.relationshipToParent &&
    previous.lineage.sideChat === next.lineage.sideChat &&
    previous.creationSource === next.creationSource &&
    (previous.delegatedFrom === undefined) === (next.delegatedFrom === undefined) &&
    previous.status === next.status &&
    isChildRunLive(previous) === isChildRunLive(next) &&
    sameData(previous.latestRunRequestedAt, next.latestRunRequestedAt) &&
    sameData(previous.latestRunCompletedAt, next.latestRunCompletedAt) &&
    sameData(previous.pendingRuntimeRequest, next.pendingRuntimeRequest) &&
    sameData(previous.pendingBackgroundTasks, next.pendingBackgroundTasks)
  );
}

function remoteWorkContribution(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): string | null {
  const parent = thread.delegatedFrom;
  return parent &&
    parent.environmentId !== environmentId &&
    thread.archivedAt === null &&
    delegatedChildIsWorking(thread)
    ? threadKey(parent)
    : null;
}

function isListedSideChat(thread: OrchestrationV2ThreadShell): boolean {
  return thread.lineage.sideChat === true && thread.lineage.parentThreadId !== null;
}

function childParentKey(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): string | null {
  const parent = thread.lineage.parentThreadId;
  if (
    parent !== null &&
    (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true)
  ) {
    return threadKey({ environmentId, threadId: parent });
  }
  if (thread.delegatedFrom !== undefined) {
    return threadKey(thread.delegatedFrom);
  }
  return null;
}

function isSubagentChild(thread: OrchestrationV2ThreadShell): boolean {
  const parentId = thread.lineage.parentThreadId;
  return (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.sideChat !== true &&
    parentId !== null &&
    parentId !== thread.id
  );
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
  /** Tags whose threads display lists leave out; null while the filter is off. */
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | null>;
  /** The environment's Thread groups setting. While off, its threads read as having no group. */
  readonly threadGroupsEnabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  type ScopedThreadCacheEntry = {
    readonly environmentId: EnvironmentId;
    readonly request: PendingSubagentRequest | null;
    readonly remote: boolean;
    readonly value: EnvironmentThreadShell;
    phasedPhase?: EnvironmentConnectionPhase;
    phasedValue?: EnvironmentThreadShell;
    extra?: Map<string, EnvironmentThreadShell>;
  };
  const scopedThreads = new WeakMap<OrchestrationV2ThreadShell, ScopedThreadCacheEntry>();
  const buildScopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    request: PendingSubagentRequest | null,
    remote: boolean,
  ): EnvironmentThreadShell => {
    const shell = presentThreadShell(environmentId, thread, request);
    // Its own run, background wait or failure outranks work it delegated elsewhere.
    const ownState =
      threadRuntimeIsActive(shell.runtime) ||
      shell.runtime?.status === "idle" ||
      shell.runtime?.status === "failed";
    return { ...shell, remoteWorking: remote && !ownState };
  };
  const scopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
    connectionPhase: EnvironmentConnectionPhase | undefined,
    remoteWork?: ReadonlySet<string>,
  ) => {
    const request = subagentRequests.size === 0 ? null : (subagentRequests.get(thread.id) ?? null);
    const remote =
      remoteWork !== undefined &&
      remoteWork.size > 0 &&
      remoteWork.has(threadKey({ environmentId, threadId: thread.id }));
    const entry = scopedThreads.get(thread);
    if (entry === undefined) {
      const value = buildScopedThread(environmentId, thread, request, remote);
      // A reconnect flips the phase of every environment at once. Idle rows keep their
      // identity, or each flip rebuilds every list holding them once per row.
      if (connectionPhase === undefined || !threadFollowsConnection(value)) {
        scopedThreads.set(thread, { environmentId, request, remote, value });
        return value;
      }
      const phased = { ...value, connectionPhase };
      scopedThreads.set(thread, {
        environmentId,
        request,
        remote,
        value,
        phasedPhase: connectionPhase,
        phasedValue: phased,
      });
      return phased;
    }
    if (
      entry.environmentId === environmentId &&
      entry.request === request &&
      entry.remote === remote
    ) {
      const value = entry.value;
      if (connectionPhase === undefined || !threadFollowsConnection(value)) return value;
      if (entry.phasedPhase === connectionPhase && entry.phasedValue !== undefined) {
        return entry.phasedValue;
      }
      if (entry.phasedPhase === undefined) {
        const phased = { ...value, connectionPhase };
        entry.phasedPhase = connectionPhase;
        entry.phasedValue = phased;
        return phased;
      }
    }
    let extra = entry.extra;
    if (extra === undefined) {
      extra = new Map();
      entry.extra = extra;
    }
    const key = `${environmentId}:${request ?? ""}:${remote}`;
    let value = extra.get(key);
    if (value === undefined) {
      value =
        entry.environmentId === environmentId &&
        entry.request === request &&
        entry.remote === remote
          ? entry.value
          : buildScopedThread(environmentId, thread, request, remote);
      extra.set(key, value);
    }
    if (connectionPhase === undefined || !threadFollowsConnection(value)) return value;
    const phasedKey = `${key}:${connectionPhase}`;
    let phased = extra.get(phasedKey);
    if (phased === undefined) {
      phased = { ...value, connectionPhase };
      extra.set(phasedKey, phased);
    }
    return phased;
  };

  const enabledEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
    Array.from(enabledEnvironmentIds(get(input.catalogValueAtom))),
  ).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentId>),
    Atom.withLabel("enabled-environment-ids"),
  );

  // One copy for each thread, so rows keep their identity between snapshots.
  const ungrouped = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();
  const ungroupThread = (thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell => {
    if (!thread.group) return thread;
    let copy = ungrouped.get(thread);
    if (!copy) ungrouped.set(thread, (copy = { ...thread, group: null }));
    return copy;
  };
  type EnvironmentThreadsState = {
    readonly raw: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly output: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly groupsEnabled: boolean;
    readonly hadGroup: boolean;
  };
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) => {
    const stateAtom = Atom.make((get): EnvironmentThreadsState => {
      const raw = get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS;
      const groupsEnabled = get(input.threadGroupsEnabledAtom(environmentId));
      const previous = Option.getOrNull(get.self<EnvironmentThreadsState>());
      let threads = raw;
      let hadGroup = false;
      if (!groupsEnabled) {
        if (previous !== null && !previous.groupsEnabled) {
          if (previous.raw === raw) {
            return previous;
          }
          const replacedIndex = getShellArrayReplacementIndex(previous.raw, raw);
          if (replacedIndex !== undefined) {
            const nextThread = raw[replacedIndex]!;
            if (!previous.hadGroup && !nextThread.group) {
              threads = raw;
              hadGroup = false;
            } else {
              hadGroup = true;
              threads = replaceThreadShellAt(
                previous.output,
                replacedIndex,
                ungroupThread(nextThread),
              );
            }
          } else {
            hadGroup = raw.some((thread) => thread.group);
            threads = hadGroup ? raw.map(ungroupThread) : raw;
          }
        } else {
          hadGroup = raw.some((thread) => thread.group);
          threads = hadGroup ? raw.map(ungroupThread) : raw;
        }
      } else if (previous !== null && previous.groupsEnabled && previous.raw === raw) {
        return previous;
      }
      return { raw, output: threads, groupsEnabled, hadGroup };
    });
    return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const threads = get(stateAtom).output;
      // A family changes the list and its visibility filter together. Publish inside
      // the batch so subscribers never see new children with the old hidden keys.
      Atom.batch(() => get.setSelf(threads));
      return threads;
    }).pipe(Atom.withLabel(`environment-threads:${environmentId}`));
  });

  type ThreadShellCell = Atom.Writable<
    OrchestrationV2ThreadShell | null,
    OrchestrationV2ThreadShell | null
  >;
  const activeCellsByRegistry = new WeakMap<
    AtomRegistry.AtomRegistry,
    Map<EnvironmentId, Map<ThreadId, ThreadShellCell>>
  >();

  // Pushes per-thread shell updates directly into mounted keyed cells in O(1) for single-row
  // streaming ticks, avoiding O(M) wake-ups across unrelated mounted thread rows.
  const environmentThreadCellSyncAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const next = get(environmentThreadsAtom(environmentId));
      const previous = Option.getOrNull(get.self<ReadonlyArray<OrchestrationV2ThreadShell>>());
      const envCells = activeCellsByRegistry.get(get.registry)?.get(environmentId);
      if (previous === null || envCells === undefined || envCells.size === 0) {
        return next;
      }
      const replacedIndex = getShellArrayReplacementIndex(previous, next);
      if (replacedIndex !== undefined) {
        const prevThread = previous[replacedIndex];
        const nextThread = next[replacedIndex];
        if (
          prevThread !== undefined &&
          nextThread !== undefined &&
          prevThread.id === nextThread.id
        ) {
          const cell = envCells.get(nextThread.id);
          if (cell !== undefined && prevThread !== nextThread) {
            get.set(cell, nextThread);
          }
          return next;
        }
      }
      Atom.batch(() => {
        if (next.length === 0) {
          for (const cell of envCells.values()) {
            get.set(cell, null);
          }
          return;
        }
        const nextIndex = getThreadShellIndexById(next);
        for (const [threadId, cell] of envCells) {
          const idx = nextIndex.get(threadId);
          get.set(cell, idx === undefined ? null : next[idx]!);
        }
      });
      return next;
    }).pipe(Atom.withLabel(`environment-thread-cell-sync:${environmentId}`)),
  );

  const threadCellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    const cell: ThreadShellCell = Atom.writable<
      OrchestrationV2ThreadShell | null,
      OrchestrationV2ThreadShell | null
    >(
      (get) => {
        get.mount(environmentThreadCellSyncAtom(ref.environmentId));
        const registry = get.registry;
        let byEnv = activeCellsByRegistry.get(registry);
        if (byEnv === undefined) {
          byEnv = new Map();
          activeCellsByRegistry.set(registry, byEnv);
        }
        let envCells = byEnv.get(ref.environmentId);
        if (envCells === undefined) {
          envCells = new Map();
          byEnv.set(ref.environmentId, envCells);
        }
        envCells.set(ref.threadId, cell);
        get.addFinalizer(() => {
          const registryByEnv = activeCellsByRegistry.get(registry);
          const currentEnvCells = registryByEnv?.get(ref.environmentId);
          if (currentEnvCells?.get(ref.threadId) === cell) {
            currentEnvCells.delete(ref.threadId);
            if (currentEnvCells.size === 0) {
              registryByEnv?.delete(ref.environmentId);
            }
          }
        });
        return (
          getThreadShellById(get.once(environmentThreadsAtom(ref.environmentId)), ref.threadId) ??
          null
        );
      },
      (ctx, value) => {
        ctx.setSelf(value);
      },
    ).pipe(Atom.withLabel(`environment-thread-cell:${key}`));
    return cell;
  });

  // Parents with a task at work on another connected environment.
  const EMPTY_REMOTE_WORK: ReadonlySet<string> = new Set();
  type RemoteWorkState = {
    readonly output: ReadonlySet<string>;
    envs: ReadonlyArray<EnvironmentId> | undefined;
    readonly connected: boolean[];
    readonly threads: Array<ReadonlyArray<OrchestrationV2ThreadShell> | undefined>;
    readonly currentConnected: boolean[];
    readonly currentThreads: Array<ReadonlyArray<OrchestrationV2ThreadShell> | undefined>;
  };
  const remoteWorkStateAtom = Atom.make((get): RemoteWorkState => {
    const previous = Option.getOrNull(get.self<RemoteWorkState>());
    const state: RemoteWorkState = previous ?? {
      output: EMPTY_REMOTE_WORK,
      envs: undefined,
      connected: [],
      threads: [],
      currentConnected: [],
      currentThreads: [],
    };
    const envIds = get(enabledEnvironmentIdsAtom);
    const sameEnvs =
      previous !== null && state.envs === envIds && state.connected.length === envIds.length;
    let connectedSame = sameEnvs;
    let changedCount = 0;
    let changedSlot = -1;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      const isConnected = get(input.connectionPhaseAtom(environmentId)) === "connected";
      state.currentConnected[i] = isConnected;
      if (connectedSame && state.connected[i] !== isConnected) {
        connectedSame = false;
      }
      const threads = isConnected ? get(environmentThreadsAtom(environmentId)) : undefined;
      state.currentThreads[i] = threads;
      if (connectedSame && state.threads[i] !== threads) {
        changedCount += 1;
        changedSlot = i;
      }
    }
    state.currentConnected.length = envIds.length;
    state.currentThreads.length = envIds.length;
    if (connectedSame) {
      if (changedCount === 0) {
        return state;
      }
      if (changedCount === 1) {
        const prevThreads = state.threads[changedSlot];
        const nextThreads = state.currentThreads[changedSlot];
        const replacedIndex =
          prevThreads !== undefined && nextThreads !== undefined
            ? getShellArrayReplacementIndex(prevThreads, nextThreads)
            : undefined;
        if (replacedIndex !== undefined) {
          const envId = envIds[changedSlot]!;
          if (
            remoteWorkContribution(envId, prevThreads![replacedIndex]!) ===
            remoteWorkContribution(envId, nextThreads![replacedIndex]!)
          ) {
            state.threads[changedSlot] = nextThreads;
            return state;
          }
        }
      }
    }
    state.envs = envIds;
    state.connected.length = envIds.length;
    state.threads.length = envIds.length;
    let next: Set<string> | undefined;
    for (let i = 0; i < envIds.length; i += 1) {
      state.connected[i] = state.currentConnected[i]!;
      const threads = state.currentThreads[i];
      state.threads[i] = threads;
      if (threads === undefined) continue;
      const environmentId = envIds[i]!;
      for (const thread of threads) {
        const contribution = remoteWorkContribution(environmentId, thread);
        if (contribution !== null) {
          next ??= new Set();
          next.add(contribution);
        }
      }
    }
    if (next === undefined) {
      if (previous !== null && state.output === EMPTY_REMOTE_WORK) {
        return state;
      }
      return { ...state, output: EMPTY_REMOTE_WORK };
    }
    if (previous !== null && next.size === state.output.size) {
      let same = true;
      for (const key of next) {
        if (!state.output.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return state;
    }
    return { ...state, output: next };
  });
  const remoteWorkAtom = Atom.make((get) => get(remoteWorkStateAtom).output).pipe(
    Atom.withLabel("environment-remote-work"),
  );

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
  type SideChatsByParentState = {
    previousThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly output: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2ThreadShell>>;
  };
  const environmentSideChatsByParentAtom = Atom.family((environmentId: EnvironmentId) => {
    const stateAtom = Atom.make((get): SideChatsByParentState => {
      const previous = Option.getOrNull(get.self<SideChatsByParentState>());
      const threads = get(environmentThreadsAtom(environmentId));
      if (previous !== null) {
        const replacedIndex = getShellArrayReplacementIndex(previous.previousThreads, threads);
        if (replacedIndex !== undefined) {
          const prevThread = previous.previousThreads[replacedIndex];
          const nextThread = threads[replacedIndex];
          if (
            prevThread !== undefined &&
            nextThread !== undefined &&
            !isListedSideChat(prevThread) &&
            !isListedSideChat(nextThread)
          ) {
            previous.previousThreads = threads;
            return previous;
          }
        }
      }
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
        if (previous !== null && previous.output === EMPTY_SIDE_CHATS_BY_PARENT) {
          previous.previousThreads = threads;
          return previous;
        }
        return { previousThreads: threads, output: EMPTY_SIDE_CHATS_BY_PARENT };
      }
      const previousOutput = previous?.output ?? EMPTY_SIDE_CHATS_BY_PARENT;
      let sameMap = previous !== null && byParent.size === previousOutput.size;
      for (const [parentId, siblings] of byParent) {
        const prior = previousOutput.get(parentId);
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
      if (sameMap) {
        previous!.previousThreads = threads;
        return previous!;
      }
      return { previousThreads: threads, output: byParent };
    });
    return Atom.make((get) => get(stateAtom).output).pipe(
      Atom.withLabel(`environment-side-chats-by-parent:${environmentId}`),
    );
  });

  // What an environment's own subagents ask. Kept apart from the tasks other
  // environments run for it, so two environments delegating to each other
  // never read each other's totals.
  type LocalSubagentRequestsState = {
    previousThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly output: ReadonlyMap<ThreadId, RolledUpRequest>;
  };
  const localSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    const stateAtom = Atom.make((get): LocalSubagentRequestsState => {
      const previous = Option.getOrNull(get.self<LocalSubagentRequestsState>());
      const threads = get(environmentThreadsAtom(environmentId));
      if (previous !== null) {
        const replacedIndex = getShellArrayReplacementIndex(previous.previousThreads, threads);
        if (replacedIndex !== undefined) {
          const prevThread = previous.previousThreads[replacedIndex];
          const nextThread = threads[replacedIndex];
          if (
            prevThread !== undefined &&
            nextThread !== undefined &&
            sameSubagentRequestFields(prevThread, nextThread)
          ) {
            previous.previousThreads = threads;
            return previous;
          }
        }
      }
      const next = pendingSubagentRequestsByThread(threads);
      if (previous !== null && sameRequests(previous.output, next)) {
        previous.previousThreads = threads;
        return previous;
      }
      return { previousThreads: threads, output: next };
    });
    return Atom.make((get) => get(stateAtom).output).pipe(
      Atom.withLabel(`environment-local-subagent-requests:${environmentId}`),
    );
  });

  // Flags for environments whose threads delegated tasks, counting what each task
  // or anything it delegated on asks. Each pass settles one more hop of a chain;
  // flags only grow, so environments delegating to each other settle too.
  const EMPTY_DELEGATED_REQUESTS: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<ThreadId, RolledUpRequest>
  > = new Map();
  type DelegatedSubagentRequestsState = {
    readonly output: ReadonlyMap<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>;
    readonly tracker: ReturnType<typeof createEnvThreadsTracker>;
    localRequests: Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>> | undefined;
    externalDelegatorThreads:
      | Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>
      | undefined;
    hadDelegatedTasks: boolean;
  };
  const delegatedSubagentRequestsStateAtom = Atom.make((get): DelegatedSubagentRequestsState => {
    const previous = Option.getOrNull(get.self<DelegatedSubagentRequestsState>());
    const state: DelegatedSubagentRequestsState = previous ?? {
      output: EMPTY_DELEGATED_REQUESTS,
      tracker: createEnvThreadsTracker(),
      localRequests: undefined,
      externalDelegatorThreads: undefined,
      hadDelegatedTasks: false,
    };
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = state.tracker.read(envIds, (runsIn) => get(environmentThreadsAtom(runsIn)));
    if (previous !== null) {
      if (!state.hadDelegatedTasks) {
        if (diff.kind === "unchanged") {
          return state;
        }
        if (
          diff.kind === "replaced" &&
          (diff.previous!.delegatedFrom === undefined ||
            diff.previous!.delegatedFrom.environmentId === diff.environmentId) &&
          (diff.next!.delegatedFrom === undefined ||
            diff.next!.delegatedFrom.environmentId === diff.environmentId)
        ) {
          state.tracker.acceptReplacement();
          return state;
        }
      } else if (
        state.localRequests !== undefined &&
        (diff.kind === "unchanged" ||
          (diff.kind === "replaced" &&
            diff.previous!.delegatedFrom?.environmentId ===
              diff.next!.delegatedFrom?.environmentId &&
            diff.previous!.delegatedFrom?.threadId === diff.next!.delegatedFrom?.threadId &&
            sameSubagentRequestFields(diff.previous!, diff.next!)))
      ) {
        let localsUnchanged = true;
        for (const [envId, prevLocal] of state.localRequests) {
          if (get(localSubagentRequestsAtom(envId)) !== prevLocal) {
            localsUnchanged = false;
          }
        }
        if (state.externalDelegatorThreads !== undefined) {
          for (const [envId, prevExternal] of state.externalDelegatorThreads) {
            if (get(environmentThreadsAtom(envId)) !== prevExternal) {
              localsUnchanged = false;
            }
          }
        }
        if (localsUnchanged) {
          if (diff.kind === "replaced") state.tracker.acceptReplacement();
          return state;
        }
      }
    }

    state.tracker.commit(envIds);
    const threadsByEnv = new Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>();
    const tasksByDelegator = new Map<
      EnvironmentId,
      Array<{
        readonly runsIn: EnvironmentId;
        readonly thread: OrchestrationV2ThreadShell;
        readonly parentThreadId: ThreadId;
      }>
    >();
    for (let i = 0; i < envIds.length; i += 1) {
      const runsIn = envIds[i]!;
      const threads = state.tracker.threadsAt(i);
      threadsByEnv.set(runsIn, threads);
      for (const thread of threads) {
        const from = thread.delegatedFrom;
        if (from === undefined || from.environmentId === runsIn) continue;
        const task = { runsIn, thread, parentThreadId: from.threadId };
        const tasks = tasksByDelegator.get(from.environmentId);
        if (tasks === undefined) tasksByDelegator.set(from.environmentId, [task]);
        else tasks.push(task);
      }
    }
    state.hadDelegatedTasks = tasksByDelegator.size > 0;
    if (tasksByDelegator.size === 0) {
      state.localRequests = undefined;
      state.externalDelegatorThreads = undefined;
      if (previous !== null && state.output === EMPTY_DELEGATED_REQUESTS) {
        return state;
      }
      return { ...state, output: EMPTY_DELEGATED_REQUESTS };
    }
    const readLocalRequests = new Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>();
    let externalDelegatorThreads:
      | Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>
      | undefined;
    let flags = new Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>();
    const requestsOf = (environmentId: EnvironmentId) => {
      const flagged = flags.get(environmentId);
      if (flagged !== undefined) return flagged;
      const local = get(localSubagentRequestsAtom(environmentId));
      readLocalRequests.set(environmentId, local);
      return local;
    };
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
        let delegatorThreads = threadsByEnv.get(environmentId);
        if (delegatorThreads === undefined) {
          delegatorThreads = get(environmentThreadsAtom(environmentId));
          threadsByEnv.set(environmentId, delegatorThreads);
          externalDelegatorThreads ??= new Map();
          externalDelegatorThreads.set(environmentId, delegatorThreads);
        }
        const requests = pendingSubagentRequestsByThread(delegatorThreads, delegated);
        if (sameRequests(requestsOf(environmentId), requests)) continue;
        next.set(environmentId, requests);
        changed = true;
      }
      flags = next;
    }
    state.localRequests = readLocalRequests;
    state.externalDelegatorThreads = externalDelegatorThreads;
    if (flags.size === 0) {
      if (previous !== null && state.output === EMPTY_DELEGATED_REQUESTS) {
        return state;
      }
      return { ...state, output: EMPTY_DELEGATED_REQUESTS };
    }
    if (previous !== null && flags.size === state.output.size) {
      let unchanged = true;
      for (const [envId, reqs] of flags) {
        const prior = state.output.get(envId);
        if (prior === undefined || !sameRequests(prior, reqs)) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return state;
    }
    return { ...state, output: flags };
  });
  const delegatedSubagentRequestsAtom = Atom.make(
    (get) => get(delegatedSubagentRequestsStateAtom).output,
  ).pipe(Atom.withLabel("environment-delegated-subagent-requests"));

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, PendingSubagentRequest> => {
      const previous = Option.getOrElse(
        get.self<ReadonlyMap<ThreadId, PendingSubagentRequest>>(),
        () => EMPTY_SUBAGENT_REQUESTS,
      );
      const rolledUp =
        get(delegatedSubagentRequestsAtom).get(environmentId) ??
        get(localSubagentRequestsAtom(environmentId));
      if (rolledUp.size === 0) {
        return EMPTY_SUBAGENT_REQUESTS;
      }
      const next = new Map<ThreadId, PendingSubagentRequest>();
      for (const [threadId, request] of rolledUp) {
        next.set(threadId, request === "user_only_input" ? "user_input" : request);
      }
      return sameRequests(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`)),
  );

  type EnvironmentThreadRefsState = {
    previousThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly output: ReadonlyArray<ScopedThreadRef>;
  };
  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    const stateAtom = Atom.make((get): EnvironmentThreadRefsState => {
      const previous = Option.getOrNull(get.self<EnvironmentThreadRefsState>());
      const threads = get(environmentThreadsAtom(environmentId));
      if (previous !== null) {
        const replacedIndex = getShellArrayReplacementIndex(previous.previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previous.previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id
        ) {
          previous.previousThreads = threads;
          return previous;
        }
        if (
          previous.output.length === threads.length &&
          threads.every((thread, index) => previous.output[index]!.threadId === thread.id)
        ) {
          previous.previousThreads = threads;
          return previous;
        }
      }
      const next =
        threads.length === 0
          ? EMPTY_SCOPED_THREAD_REFS
          : threads.map((thread) => ({
              environmentId,
              threadId: thread.id,
            }));
      return { previousThreads: threads, output: next };
    });
    return Atom.make((get) => get(stateAtom).output).pipe(
      Atom.withLabel(`environment-thread-refs:${environmentId}`),
    );
  });

  type EnvironmentThreadRefsByProjectState = {
    previousThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly output: ReadonlyMap<ProjectId, ReadonlyArray<ScopedThreadRef>>;
  };
  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    const stateAtom = Atom.make((get): EnvironmentThreadRefsByProjectState => {
      const previous = Option.getOrNull(get.self<EnvironmentThreadRefsByProjectState>());
      const threads = get(environmentThreadsAtom(environmentId));
      if (previous !== null) {
        const replacedIndex = getShellArrayReplacementIndex(previous.previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previous.previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id &&
          previous.previousThreads[replacedIndex]?.projectId === threads[replacedIndex]?.projectId
        ) {
          previous.previousThreads = threads;
          return previous;
        }
      }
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
        if (previous !== null && previous.output === EMPTY_THREAD_REFS_BY_PROJECT) {
          previous.previousThreads = threads;
          return previous;
        }
        return { previousThreads: threads, output: EMPTY_THREAD_REFS_BY_PROJECT };
      }
      const previousOutput = previous?.output ?? EMPTY_THREAD_REFS_BY_PROJECT;
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previousOutput.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      if (previous !== null && next.size === previousOutput.size) {
        const previousEntries = previousOutput.entries();
        let unchanged = true;
        for (const [projectId, refs] of next) {
          const priorEntry = previousEntries.next().value;
          if (priorEntry === undefined || priorEntry[0] !== projectId || priorEntry[1] !== refs) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) {
          previous.previousThreads = threads;
          return previous;
        }
      }
      return { previousThreads: threads, output: next };
    });
    return Atom.make((get) => get(stateAtom).output).pipe(
      Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`),
    );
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
      const source = get(threadCellAtomFamily(key));
      return source === null
        ? null
        : scopedThread(
            ref.environmentId,
            source,
            get(pendingSubagentRequestsAtom(ref.environmentId)),
            get(input.connectionPhaseAtom(ref.environmentId)),
            get(remoteWorkAtom),
          );
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  // Keeps the previous shell while only recorded opens or (during a run) streaming
  // ticks changed; anything that needs live opens or counts reads threadShellAtom.
  const quietThreadShellAtomFamily = Atom.family((key: string) =>
    Atom.make((get): EnvironmentThreadShell | null => {
      const previous = Option.getOrNull(get.self<EnvironmentThreadShell | null>());
      const next = get(threadShellAtomFamily(key));
      if (previous !== null && next !== null && sameQuietThreadShell(previous, next)) {
        return previous;
      }
      return next;
    }).pipe(Atom.withLabel(`environment-quiet-thread-shell:${key}`)),
  );

  // Workspace pickers read only where the thread's files live, so runs, visits and
  // status changes leave them alone.
  const threadWorkspaceAtomFamily = Atom.family((key: string) =>
    Atom.make((get): ThreadWorkspace | null => {
      const shell = get(threadShellAtomFamily(key));
      if (shell === null) return null;
      const previous = Option.getOrNull(get.self<ThreadWorkspace | null>());
      if (previous?.projectId === shell.projectId && previous.worktreePath === shell.worktreePath) {
        return previous;
      }
      return { projectId: shell.projectId, worktreePath: shell.worktreePath };
    }).pipe(Atom.withLabel(`environment-thread-workspace:${key}`)),
  );

  type HasChildThreadInputsState = {
    readonly output: boolean;
    readonly tracker: ReturnType<typeof createEnvThreadsTracker>;
  };
  const hasChildThreadInputsStateAtom = Atom.make((get): HasChildThreadInputsState => {
    const previous = Option.getOrNull(get.self<HasChildThreadInputsState>());
    const state: HasChildThreadInputsState = previous ?? {
      output: false,
      tracker: createEnvThreadsTracker(),
    };
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = state.tracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (previous !== null) {
      if (diff.kind === "unchanged") {
        return state;
      }
      if (diff.kind === "replaced" && asksParent(diff.previous!) === asksParent(diff.next!)) {
        state.tracker.acceptReplacement();
        return state;
      }
    }
    state.tracker.commit(envIds);
    let next = false;
    for (let i = 0; i < envIds.length; i += 1) {
      if (state.tracker.threadsAt(i).some(asksParent)) {
        next = true;
        break;
      }
    }
    if (previous !== null && next === state.output) {
      return state;
    }
    return { output: next, tracker: state.tracker };
  });
  const hasChildThreadInputsAtom = Atom.make(
    (get) => get(hasChildThreadInputsStateAtom).output,
  ).pipe(Atom.withLabel("environment-has-child-thread-inputs"));

  type ChildrenByParentMap = Map<
    string,
    Array<{
      readonly environmentId: EnvironmentId;
      readonly thread: OrchestrationV2ThreadShell;
    }>
  >;
  type ChildrenByParentKeyState = {
    readonly output: ChildrenByParentMap;
    readonly tracker: ReturnType<typeof createEnvThreadsTracker>;
  };
  const childrenByParentKeyStateAtom = Atom.make((get): ChildrenByParentKeyState => {
    const previous = Option.getOrNull(get.self<ChildrenByParentKeyState>());
    const tracker = previous?.tracker ?? createEnvThreadsTracker();
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = tracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (previous !== null) {
      if (diff.kind === "unchanged") {
        return previous;
      }
      if (
        diff.kind === "replaced" &&
        childParentKey(diff.environmentId!, diff.previous!) === null &&
        childParentKey(diff.environmentId!, diff.next!) === null
      ) {
        tracker.acceptReplacement();
        return previous;
      }
    }
    tracker.commit(envIds);
    const children: ChildrenByParentMap = new Map();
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
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      for (const thread of tracker.threadsAt(i)) {
        const parent = thread.lineage.parentThreadId;
        if (
          parent !== null &&
          (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true)
        ) {
          addChild({ environmentId, threadId: parent }, environmentId, thread);
        } else if (thread.delegatedFrom !== undefined) {
          addChild(thread.delegatedFrom, environmentId, thread);
        }
      }
    }
    return { output: children, tracker };
  });
  const childrenByParentKeyAtom = Atom.make((get) => get(childrenByParentKeyStateAtom).output).pipe(
    Atom.withLabel("environment-children-by-parent-key"),
  );

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript. A task
  // delegated to a linked environment is a child too, with its own subagents.
  const childThreadInputsAtomFamily = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
      const previous = Option.getOrElse(
        get.self<ReadonlyArray<EnvironmentThreadShell>>(),
        () => EMPTY_THREAD_SHELLS,
      );
      if (!get(hasChildThreadInputsAtom)) {
        return EMPTY_THREAD_SHELLS;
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
          if (asksParent(thread)) {
            next.push(
              scopedThread(
                environmentId,
                thread,
                get(pendingSubagentRequestsAtom(environmentId)),
                get(input.connectionPhaseAtom(environmentId)),
              ),
            );
          }
        }
      }
      // Indicators read only ids, titles and the request kind, so other shell
      // updates keep the old array.
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.environmentId === next[index]?.environmentId &&
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals,
        )
      ) {
        return previous;
      }
      return next.length === 0 ? EMPTY_THREAD_SHELLS : next;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs:${key}`)),
  );

  // A parent's side chats. Rows read only ids, titles and whether one needs the user, so
  // streaming updates keep the old array.
  const sideChatsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
      const previous = Option.getOrElse(
        get.self<ReadonlyArray<EnvironmentThreadShell>>(),
        () => EMPTY_THREAD_SHELLS,
      );
      const sideChats = get(environmentSideChatsByParentAtom(ref.environmentId)).get(ref.threadId);
      if (sideChats === undefined) {
        return EMPTY_THREAD_SHELLS;
      }
      const subagentRequests = get(pendingSubagentRequestsAtom(ref.environmentId));
      const next = sideChats.map((thread) =>
        scopedThread(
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
      return next;
    }).pipe(Atom.withLabel(`environment-side-chats:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    return Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
      const previous = Option.getOrElse(
        get.self<ReadonlyArray<EnvironmentThreadShell>>(),
        () => EMPTY_THREAD_SHELLS,
      );
      const next: EnvironmentThreadShell[] = [];
      const remote = get(remoteWorkAtom);
      const seen = new Set<string>();
      for (const projectRef of projectRefs) {
        const refs =
          get(environmentThreadRefsByProjectAtom(projectRef.environmentId)).get(
            projectRef.projectId,
          ) ?? EMPTY_SCOPED_THREAD_REFS;
        if (refs.length === 0) continue;
        const threads = get(environmentThreadsAtom(projectRef.environmentId));
        const subagentRequests = get(pendingSubagentRequestsAtom(projectRef.environmentId));
        const connectionPhase = get(input.connectionPhaseAtom(projectRef.environmentId));
        for (const ref of refs) {
          const refKey = threadKey(ref);
          if (seen.has(refKey)) {
            continue;
          }
          seen.add(refKey);
          const thread = getThreadShellById(threads, ref.threadId);
          if (thread !== undefined) {
            next.push(
              scopedThread(ref.environmentId, thread, subagentRequests, connectionPhase, remote),
            );
          }
        }
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      return next.length === 0 ? EMPTY_THREAD_SHELLS : next;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  const threadRefsAtom = Atom.make((get): ReadonlyArray<ScopedThreadRef> => {
    const previous = Option.getOrElse(
      get.self<ReadonlyArray<ScopedThreadRef>>(),
      () => EMPTY_SCOPED_THREAD_REFS,
    );
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    return threadRefsEqual(previous, refs)
      ? previous
      : refs.length === 0
        ? EMPTY_SCOPED_THREAD_REFS
        : refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  type ThreadShellsState = {
    readonly output: ReadonlyArray<EnvironmentThreadShell>;
    readonly remote: ReadonlySet<string>;
    readonly tracker: ReturnType<typeof createScopedListEnvTracker>;
    readonly offsets: number[];
  };
  const threadShellsStateAtom = Atom.make((get): ThreadShellsState => {
    const previous = Option.getOrNull(get.self<ThreadShellsState>());
    const tracker = previous?.tracker ?? createScopedListEnvTracker();
    const offsets = previous?.offsets ?? [];
    const remote = get(remoteWorkAtom);
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = tracker.read(
      envIds,
      previous !== null && previous.remote === remote,
      (environmentId) => get(pendingSubagentRequestsAtom(environmentId)),
      (environmentId) => get(input.connectionPhaseAtom(environmentId)),
      (environmentId) => get(environmentThreadsAtom(environmentId)),
    );
    if (previous !== null) {
      if (diff.kind === "unchanged") return previous;
      if (diff.kind === "replaced") {
        const { slot, replacedIndex, environmentId, next: nextThread } = diff;
        tracker.acceptReplacement();
        const nextScoped = scopedThread(
          environmentId!,
          nextThread!,
          tracker.requestsAt(slot),
          tracker.phaseAt(slot),
          remote,
        );
        const outputIndex = offsets[slot]! + replacedIndex;
        if (previous.output[outputIndex] === nextScoped) {
          return previous;
        }
        return {
          output: replaceShellArrayItem(previous.output, outputIndex, nextScoped),
          remote,
          tracker,
          offsets,
        };
      }
    }
    tracker.commit(envIds);
    const next: EnvironmentThreadShell[] = [];
    offsets.length = envIds.length;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      const subagentRequests = tracker.requestsAt(i);
      const connectionPhase = tracker.phaseAt(i);
      offsets[i] = next.length;
      for (const thread of tracker.threadsAt(i)) {
        next.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
      }
    }
    return { output: next, remote, tracker, offsets };
  });
  const threadShellsAtom = Atom.make((get) => get(threadShellsStateAtom).output).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-thread-shell-list"),
  );

  // Point reads and threadShellsAtom stay complete, so code that asks whether a thread
  // exists (outboxes, drafts, removals) never mistakes a hidden thread for a missing one.
  const hiddenThreadKeysAtom = Atom.make((get): ReadonlySet<string> => {
    const previous = Option.getOrElse(get.self<ReadonlySet<string>>(), () => NO_HIDDEN_THREADS);
    const environments = Array.from(
      enabledEnvironmentIds(get(input.catalogValueAtom)),
      (environmentId) => ({
        environmentId,
        hiddenTags: get(input.hiddenThreadTagsAtom(environmentId)),
      }),
    );
    // Read shells only while some environment hides tags, so streaming ticks cost nothing otherwise.
    if (!environments.some((environment) => environment.hiddenTags !== null)) {
      return NO_HIDDEN_THREADS;
    }
    const next = hiddenThreadKeys(
      environments.map((environment) => ({
        ...environment,
        threads: get(environmentThreadsAtom(environment.environmentId)),
      })),
    );
    if (next.size === previous.size && [...next].every((key) => previous.has(key))) {
      return previous;
    }
    return next;
  }).pipe(Atom.withLabel("environment-hidden-thread-keys"));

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
  type MovedCopyKeysState = {
    readonly output: ReadonlySet<string>;
    readonly tracker: ReturnType<typeof createEnvThreadsTracker>;
    watchedContinuations: Map<string, boolean> | undefined;
  };
  const movedCopyKeysStateAtom = Atom.make((get): MovedCopyKeysState => {
    const previous = Option.getOrNull(get.self<MovedCopyKeysState>());
    const state: MovedCopyKeysState = previous ?? {
      output: NO_HIDDEN_THREADS,
      tracker: createEnvThreadsTracker(),
      watchedContinuations: undefined,
    };
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = state.tracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (previous !== null && state.watchedContinuations !== undefined) {
      if (
        diff.kind === "unchanged" ||
        (diff.kind === "replaced" &&
          diff.previous!.id === diff.next!.id &&
          sameData(diff.previous!.handoff, diff.next!.handoff))
      ) {
        let continuationsUnchanged = true;
        for (const [continuationKey, prevGone] of state.watchedContinuations) {
          if (get(continuationGoneAtom(continuationKey)) !== prevGone) {
            continuationsUnchanged = false;
          }
        }
        if (continuationsUnchanged) {
          if (diff.kind === "replaced") state.tracker.acceptReplacement();
          return state;
        }
      }
    }
    state.tracker.commit(envIds);
    const threadsByEnv = new Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>();
    for (let i = 0; i < envIds.length; i += 1) {
      threadsByEnv.set(envIds[i]!, state.tracker.threadsAt(i));
    }
    const watchedContinuations = new Map<string, boolean>();
    let next: Set<string> | undefined;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      for (const thread of state.tracker.threadsAt(i)) {
        const handoff = thread.handoff;
        if (handoff?.state !== "departed") continue;
        const destinationThreads = threadsByEnv.get(handoff.environmentId);
        if (
          destinationThreads !== undefined &&
          !getThreadShellIndexById(destinationThreads).has(handoff.threadId)
        ) {
          const continuationKey = threadKey({
            environmentId: handoff.environmentId,
            threadId: handoff.threadId,
          });
          const gone = get(continuationGoneAtom(continuationKey));
          watchedContinuations.set(continuationKey, gone);
          if (gone) {
            next ??= new Set();
            next.add(threadKey({ environmentId, threadId: thread.id }));
          }
        }
      }
    }
    state.watchedContinuations = watchedContinuations;
    if (next === undefined) {
      if (previous !== null && state.output === NO_HIDDEN_THREADS) {
        return state;
      }
      return { ...state, output: NO_HIDDEN_THREADS };
    }
    if (previous !== null && next.size === state.output.size) {
      let same = true;
      for (const key of next) {
        if (!state.output.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return state;
    }
    return { ...state, output: next };
  });
  const movedCopyKeysAtom = Atom.make((get) => get(movedCopyKeysStateAtom).output).pipe(
    Atom.withLabel("environment-moved-copy-keys"),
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

  // Built directly over per-environment threads so quiet streaming ticks skip copying the
  // full list array in threadShellsAtom just for quietRows to discard it.
  type QuietThreadShellsState = {
    readonly output: ReadonlyArray<EnvironmentThreadShell>;
    hidden: ReadonlySet<string>;
    movedCopies: ReadonlySet<string>;
    remote: ReadonlySet<string>;
    filteredIndices: Array<Map<ThreadId, number>> | undefined;
    readonly tracker: ReturnType<typeof createScopedListEnvTracker>;
    readonly offsets: number[];
  };
  const quietThreadShellsStateAtom = Atom.make((get): QuietThreadShellsState => {
    const previous = Option.getOrNull(get.self<QuietThreadShellsState>());
    const tracker = previous?.tracker ?? createScopedListEnvTracker();
    const offsets = previous?.offsets ?? [];
    const hidden = get(hiddenThreadKeysAtom);
    const movedCopies = get(movedCopyKeysAtom);
    const remote = get(remoteWorkAtom);
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = tracker.read(
      envIds,
      previous !== null &&
        previous.hidden === hidden &&
        previous.movedCopies === movedCopies &&
        previous.remote === remote,
      (environmentId) => get(pendingSubagentRequestsAtom(environmentId)),
      (environmentId) => get(input.connectionPhaseAtom(environmentId)),
      (environmentId) => get(environmentThreadsAtom(environmentId)),
    );
    if (previous !== null) {
      if (diff.kind === "unchanged") return previous;
      if (diff.kind === "replaced" && diff.previous!.id === diff.next!.id) {
        const { slot, replacedIndex, environmentId, next: nextThread } = diff;
        tracker.acceptReplacement();
        const outputIndex =
          previous.filteredIndices === undefined
            ? offsets[slot]! + replacedIndex
            : previous.filteredIndices[slot]?.get(nextThread!.id);
        if (outputIndex === undefined) return previous;
        const held = previous.output[outputIndex]!;
        if (
          sameQuietThread(
            held.source,
            nextThread!,
            threadRuntimeIsActive(shellRuntime(nextThread!)),
          )
        ) {
          return previous;
        }
        const nextScoped = scopedThread(
          environmentId!,
          nextThread!,
          tracker.requestsAt(slot),
          tracker.phaseAt(slot),
          remote,
        );
        if (held === nextScoped || sameQuietThreadShell(held, nextScoped)) {
          return previous;
        }
        return {
          output: replaceShellArrayItem(previous.output, outputIndex, nextScoped),
          hidden,
          movedCopies,
          remote,
          filteredIndices: previous.filteredIndices,
          tracker,
          offsets,
        };
      }
    }
    tracker.commit(envIds);
    const isFiltering = hidden.size > 0 || movedCopies.size > 0;
    const live: EnvironmentThreadShell[] = [];
    const filteredIndices = isFiltering
      ? new Array<Map<ThreadId, number>>(envIds.length)
      : undefined;
    offsets.length = envIds.length;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      const subagentRequests = tracker.requestsAt(i);
      const connectionPhase = tracker.phaseAt(i);
      offsets[i] = live.length;
      const envIndex = filteredIndices === undefined ? undefined : new Map<ThreadId, number>();
      if (filteredIndices !== undefined) filteredIndices[i] = envIndex!;
      for (const thread of tracker.threadsAt(i)) {
        if (isFiltering) {
          const key = threadKey({ environmentId, threadId: thread.id });
          if (hidden.has(key) || movedCopies.has(key)) continue;
          envIndex!.set(thread.id, live.length);
        }
        live.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
      }
    }
    const next =
      previous !== null && previous.output.length > 0
        ? reconcileQuietShells(previous.output, live)
        : live;
    if (previous !== null && next === previous.output) {
      previous.hidden = hidden;
      previous.movedCopies = movedCopies;
      previous.remote = remote;
      previous.filteredIndices = filteredIndices;
      return previous;
    }
    return {
      output: next,
      hidden,
      movedCopies,
      remote,
      filteredIndices,
      tracker,
      offsets,
    };
  });
  const quietThreadShellsAtom = Atom.make((get) => get(quietThreadShellsStateAtom).output).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-quiet-thread-shell-list"),
  );

  type DelegatedUnderParentState = {
    readonly output: ReadonlySet<string>;
    readonly tracker: ReturnType<typeof createEnvThreadsTracker>;
  };
  const delegatedUnderParentStateAtom = Atom.make((get): DelegatedUnderParentState => {
    const previous = Option.getOrNull(get.self<DelegatedUnderParentState>());
    const state: DelegatedUnderParentState = previous ?? {
      output: NO_HIDDEN_THREADS,
      tracker: createEnvThreadsTracker(),
    };
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = state.tracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (previous !== null) {
      if (diff.kind === "unchanged") {
        return state;
      }
      if (
        diff.kind === "replaced" &&
        diff.previous!.id === diff.next!.id &&
        (diff.previous!.archivedAt === null) === (diff.next!.archivedAt === null) &&
        diff.previous!.delegatedFrom?.environmentId === diff.next!.delegatedFrom?.environmentId &&
        diff.previous!.delegatedFrom?.threadId === diff.next!.delegatedFrom?.threadId
      ) {
        state.tracker.acceptReplacement();
        return state;
      }
    }
    state.tracker.commit(envIds);
    const threadsByEnv = new Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>();
    for (let i = 0; i < envIds.length; i += 1) {
      threadsByEnv.set(envIds[i]!, state.tracker.threadsAt(i));
    }
    let next: Set<string> | undefined;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      for (const thread of state.tracker.threadsAt(i)) {
        const parent = thread.delegatedFrom;
        if (parent === undefined) continue;
        const parentThreads = threadsByEnv.get(parent.environmentId);
        if (
          parentThreads !== undefined &&
          // An archived parent leaves navigation; its task there stays listed on its own.
          getThreadShellById(parentThreads, parent.threadId)?.archivedAt === null
        ) {
          next ??= new Set();
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    if (next === undefined) {
      if (previous !== null && state.output === NO_HIDDEN_THREADS) {
        return state;
      }
      return { output: NO_HIDDEN_THREADS, tracker: state.tracker };
    }
    if (previous !== null && next.size === state.output.size) {
      let same = true;
      for (const key of next) {
        if (!state.output.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return state;
    }
    return { output: next, tracker: state.tracker };
  });
  const delegatedUnderParentAtom = Atom.make(
    (get) => get(delegatedUnderParentStateAtom).output,
  ).pipe(Atom.withLabel("environment-delegated-under-parent"));

  // Lists that arrange threads read navigationThreadShellsAtom; search paths read
  // liveNavigationThreadShellsAtom so open recency stays current while searching.
  type NavigationThreadShellsState = {
    readonly output: ReadonlyArray<EnvironmentThreadShell>;
    indexByEnv: Array<Map<ThreadId, number>>;
    underParent: ReadonlySet<string>;
    hidden: ReadonlySet<string>;
    movedCopies: ReadonlySet<string>;
    remote: ReadonlySet<string>;
    readonly tracker: ReturnType<typeof createScopedListEnvTracker>;
  };
  const createNavigationThreadShellsAtom = (quiet: boolean, label: string) => {
    const stateAtom = Atom.make((get): NavigationThreadShellsState => {
      const previous = Option.getOrNull(get.self<NavigationThreadShellsState>());
      const tracker = previous?.tracker ?? createScopedListEnvTracker();
      const underParent = get(delegatedUnderParentAtom);
      const hidden = get(hiddenThreadKeysAtom);
      const liveDestinationCopies = get(movedCopyKeysAtom);
      const remote = get(remoteWorkAtom);
      const envIds = get(enabledEnvironmentIdsAtom);
      const diff = tracker.read(
        envIds,
        previous !== null &&
          previous.underParent === underParent &&
          previous.hidden === hidden &&
          previous.movedCopies === liveDestinationCopies &&
          previous.remote === remote,
        (environmentId) => get(pendingSubagentRequestsAtom(environmentId)),
        (environmentId) => get(input.connectionPhaseAtom(environmentId)),
        (environmentId) => get(environmentThreadsAtom(environmentId)),
      );
      if (previous !== null) {
        if (diff.kind === "unchanged") return previous;
        if (diff.kind === "replaced") {
          const prevThread = diff.previous!;
          const nextThread = diff.next!;
          if (
            prevThread.id === nextThread.id &&
            (prevThread.archivedAt === null) === (nextThread.archivedAt === null) &&
            isListedThreadLineage(prevThread.lineage) ===
              isListedThreadLineage(nextThread.lineage) &&
            prevThread.handoff?.state !== "departed" &&
            nextThread.handoff?.state !== "departed"
          ) {
            const { slot, environmentId } = diff;
            tracker.acceptReplacement();
            const navIdx = previous.indexByEnv[slot]?.get(nextThread.id);
            if (navIdx === undefined) return previous;
            const held = previous.output[navIdx]!;
            if (
              quiet &&
              sameQuietThread(
                held.source,
                nextThread,
                threadRuntimeIsActive(shellRuntime(nextThread)),
              )
            ) {
              return previous;
            }
            const nextScoped = scopedThread(
              environmentId!,
              nextThread,
              tracker.requestsAt(slot),
              tracker.phaseAt(slot),
              remote,
            );
            if (held === nextScoped || (quiet && sameQuietThreadShell(held, nextScoped))) {
              return previous;
            }
            return {
              output: replaceShellArrayItem(previous.output, navIdx, nextScoped),
              indexByEnv: previous.indexByEnv,
              underParent,
              hidden,
              movedCopies: liveDestinationCopies,
              remote,
              tracker,
            };
          }
        }
      }
      tracker.commit(envIds);
      const live: EnvironmentThreadShell[] = [];
      for (let i = 0; i < envIds.length; i += 1) {
        const environmentId = envIds[i]!;
        const subagentRequests = tracker.requestsAt(i);
        const connectionPhase = tracker.phaseAt(i);
        for (const thread of tracker.threadsAt(i)) {
          if (
            thread.archivedAt !== null ||
            isShownUnderParent(
              { environmentId, threadId: thread.id },
              thread.lineage,
              underParent,
            ) ||
            (hidden.size > 0 && hidden.has(threadKey({ environmentId, threadId: thread.id }))) ||
            (liveDestinationCopies.size > 0 &&
              liveDestinationCopies.has(threadKey({ environmentId, threadId: thread.id })))
          ) {
            continue;
          }
          live.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
        }
      }
      const movedCopies = movedThreadCopyKeys(live);
      if (movedCopies.size > 0) {
        const listed = live.filter(
          (thread) =>
            !movedCopies.has(
              threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
            ),
        );
        live.length = 0;
        live.push(...listed);
      }
      const next =
        quiet && previous !== null && previous.output.length > 0
          ? reconcileQuietShells(previous.output, live)
          : live;
      const envSlotById = new Map<EnvironmentId, number>();
      const indexByEnv = new Array<Map<ThreadId, number>>(envIds.length);
      for (let i = 0; i < envIds.length; i += 1) {
        envSlotById.set(envIds[i]!, i);
        indexByEnv[i] = new Map();
      }
      for (let i = 0; i < next.length; i += 1) {
        const row = next[i]!;
        const slot = envSlotById.get(row.environmentId);
        if (slot !== undefined) indexByEnv[slot]!.set(row.id, i);
      }
      if (previous !== null && next === previous.output) {
        previous.indexByEnv = indexByEnv;
        previous.underParent = underParent;
        previous.hidden = hidden;
        previous.movedCopies = liveDestinationCopies;
        previous.remote = remote;
        return previous;
      }
      return {
        output: next,
        indexByEnv,
        underParent,
        hidden,
        movedCopies: liveDestinationCopies,
        remote,
        tracker,
      };
    });
    return Atom.make((get) => get(stateAtom).output).pipe(
      Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
      Atom.withLabel(label),
    );
  };

  const liveNavigationThreadShellsAtom = createNavigationThreadShellsAtom(
    false,
    "environment-live-navigation-thread-shells",
  );

  const navigationThreadShellsAtom = createNavigationThreadShellsAtom(
    true,
    "environment-navigation-thread-shells",
  );

  // Hidden members (including older subagents with a group) must not keep a settled group in pickers.
  const readListedGroups = createListedThreadGroupsCache();
  const listedThreadGroupsAtom = Atom.make((get) =>
    readListedGroups(get(navigationThreadShellsAtom)),
  );

  // Quiet subagent children grouped by parent thread; suppresses streaming ticks on running subagents.
  type SubagentChildrenByParentState = {
    previousQuiet: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly output: Map<ThreadId, OrchestrationV2ThreadShell[]>;
  };
  const subagentChildrenByParentAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    const quietThreads = quietRows(
      environmentThreadsAtom(environmentId),
      (thread) => thread.id,
      (before, after) => sameQuietThread(before, after, threadRuntimeIsActive(shellRuntime(after))),
    );
    const stateAtom = Atom.make((get): SubagentChildrenByParentState => {
      const previous = Option.getOrNull(get.self<SubagentChildrenByParentState>());
      const threads = get(quietThreads);
      if (previous !== null) {
        const replacedIndex = getShellArrayReplacementIndex(previous.previousQuiet, threads);
        if (replacedIndex !== undefined) {
          const prevThread = previous.previousQuiet[replacedIndex];
          const nextThread = threads[replacedIndex];
          if (
            prevThread !== undefined &&
            nextThread !== undefined &&
            !isSubagentChild(prevThread) &&
            !isSubagentChild(nextThread)
          ) {
            previous.previousQuiet = threads;
            return previous;
          }
        }
      }
      const next = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of threads) {
        if (!isSubagentChild(thread)) continue;
        const parentId = thread.lineage.parentThreadId!;
        const existing = next.get(parentId);
        if (existing) existing.push(thread);
        else next.set(parentId, [thread]);
      }
      return { previousQuiet: threads, output: next };
    });
    const grouped = Atom.make((get) => get(stateAtom).output);
    return Atom.withEquality(grouped, (previous, next) => {
      if (previous === next) return true;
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

  return {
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
    delegatedUnderParentAtom,
    pendingSubagentRequestsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    quietThreadShellAtom: (ref: ScopedThreadRef) => quietThreadShellAtomFamily(threadKey(ref)),
    threadWorkspaceAtom: (ref: ScopedThreadRef) => threadWorkspaceAtomFamily(threadKey(ref)),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
    descendantSubagentsAtom: (ref: ScopedThreadRef) =>
      descendantSubagentsAtomFamily(threadKey(ref)),
    sideChatsAtom: (ref: ScopedThreadRef) => sideChatsAtomFamily(threadKey(ref)),
  };
}
