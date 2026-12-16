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
        diff.slot = -1;
        diff.environmentId = undefined;
        diff.previous = undefined;
        diff.next = undefined;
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
      diff.slot = -1;
      diff.environmentId = undefined;
      diff.previous = undefined;
      diff.next = undefined;
      return diff;
    },
    acceptReplacement() {
      if (diff.slot >= 0) {
        previousThreads[diff.slot] = currentThreads[diff.slot]!;
      }
    },
    commit(envIds: ReadonlyArray<EnvironmentId>) {
      previousEnvs = envIds;
      previousThreads.length = envIds.length;
      for (let i = 0; i < envIds.length; i += 1) {
        previousThreads[i] = currentThreads[i]!;
      }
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
          diff.slot = -1;
          diff.replacedIndex = -1;
          diff.environmentId = undefined;
          diff.previous = undefined;
          diff.next = undefined;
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
      diff.slot = -1;
      diff.replacedIndex = -1;
      diff.environmentId = undefined;
      diff.previous = undefined;
      diff.next = undefined;
      return diff;
    },
    acceptReplacement() {
      if (diff.slot >= 0) previousThreads[diff.slot] = currentThreads[diff.slot]!;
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
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousRaw: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previousOutput: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previousGroupsEnabled: boolean | undefined;
    let previousHadGroup = false;
    return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const raw = get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS;
      const groupsEnabled = get(input.threadGroupsEnabledAtom(environmentId));
      let threads = raw;
      if (!groupsEnabled) {
        const replacedIndex =
          previousRaw !== undefined &&
          previousOutput !== undefined &&
          previousGroupsEnabled === false
            ? getShellArrayReplacementIndex(previousRaw, raw)
            : undefined;
        if (replacedIndex !== undefined) {
          const nextThread = raw[replacedIndex]!;
          if (!previousHadGroup && !nextThread.group) {
            threads = raw;
          } else if (previousHadGroup && nextThread.group) {
            threads = replaceThreadShellAt(
              previousOutput!,
              replacedIndex,
              ungroupThread(nextThread),
            );
          } else {
            previousHadGroup = raw.some((thread) => thread.group);
            threads = previousHadGroup ? raw.map(ungroupThread) : raw;
          }
        } else {
          previousHadGroup = raw.some((thread) => thread.group);
          threads = previousHadGroup ? raw.map(ungroupThread) : raw;
        }
      } else {
        previousHadGroup = false;
      }
      previousRaw = raw;
      previousOutput = threads;
      previousGroupsEnabled = groupsEnabled;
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
  let previousRemoteWork: ReadonlySet<string> = EMPTY_REMOTE_WORK;
  let previousRemoteEnvs: ReadonlyArray<EnvironmentId> | undefined;
  const previousRemoteConnected: boolean[] = [];
  const previousRemoteThreads: Array<ReadonlyArray<OrchestrationV2ThreadShell> | undefined> = [];
  const currentRemoteConnected: boolean[] = [];
  const currentRemoteThreads: Array<ReadonlyArray<OrchestrationV2ThreadShell> | undefined> = [];
  const remoteWorkAtom = Atom.make((get) => {
    const envIds = get(enabledEnvironmentIdsAtom);
    const sameEnvs =
      previousRemoteEnvs === envIds && previousRemoteConnected.length === envIds.length;
    let connectedSame = sameEnvs;
    let changedCount = 0;
    let changedSlot = -1;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      const isConnected = get(input.connectionPhaseAtom(environmentId)) === "connected";
      currentRemoteConnected[i] = isConnected;
      if (connectedSame && previousRemoteConnected[i] !== isConnected) {
        connectedSame = false;
      }
      const threads = isConnected ? get(environmentThreadsAtom(environmentId)) : undefined;
      currentRemoteThreads[i] = threads;
      if (connectedSame && previousRemoteThreads[i] !== threads) {
        changedCount += 1;
        changedSlot = i;
      }
    }
    currentRemoteConnected.length = envIds.length;
    currentRemoteThreads.length = envIds.length;
    if (connectedSame) {
      if (changedCount === 0) {
        return previousRemoteWork;
      }
      if (changedCount === 1) {
        const prevThreads = previousRemoteThreads[changedSlot];
        const nextThreads = currentRemoteThreads[changedSlot];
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
            previousRemoteThreads[changedSlot] = nextThreads;
            return previousRemoteWork;
          }
        }
      }
    }
    previousRemoteEnvs = envIds;
    previousRemoteConnected.length = envIds.length;
    previousRemoteThreads.length = envIds.length;
    let next: Set<string> | undefined;
    for (let i = 0; i < envIds.length; i += 1) {
      previousRemoteConnected[i] = currentRemoteConnected[i]!;
      const threads = currentRemoteThreads[i];
      previousRemoteThreads[i] = threads;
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
        if (replacedIndex !== undefined) {
          const prevThread = previousThreads[replacedIndex];
          const nextThread = threads[replacedIndex];
          if (
            prevThread !== undefined &&
            nextThread !== undefined &&
            !isListedSideChat(prevThread) &&
            !isListedSideChat(nextThread)
          ) {
            previousThreads = threads;
            return previous;
          }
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
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<ThreadId, RolledUpRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (replacedIndex !== undefined) {
          const prevThread = previousThreads[replacedIndex];
          const nextThread = threads[replacedIndex];
          if (
            prevThread !== undefined &&
            nextThread !== undefined &&
            sameSubagentRequestFields(prevThread, nextThread)
          ) {
            previousThreads = threads;
            return previous;
          }
        }
      }
      previousThreads = threads;
      const next = pendingSubagentRequestsByThread(threads);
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
  const delegatedTracker = createEnvThreadsTracker();
  let previousDelegatedLocalRequests:
    | Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>
    | undefined;
  let previousExternalDelegatorThreads:
    | Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>
    | undefined;
  let previousHadDelegatedTasks = false;
  const delegatedSubagentRequestsAtom = Atom.make((get) => {
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = delegatedTracker.read(envIds, (runsIn) => get(environmentThreadsAtom(runsIn)));
    if (!previousHadDelegatedTasks) {
      if (diff.kind === "unchanged") {
        return previousDelegatedRequests;
      }
      if (
        diff.kind === "replaced" &&
        (diff.previous!.delegatedFrom === undefined ||
          diff.previous!.delegatedFrom.environmentId === diff.environmentId) &&
        (diff.next!.delegatedFrom === undefined ||
          diff.next!.delegatedFrom.environmentId === diff.environmentId)
      ) {
        delegatedTracker.acceptReplacement();
        return previousDelegatedRequests;
      }
    } else if (
      previousDelegatedLocalRequests !== undefined &&
      (diff.kind === "unchanged" ||
        (diff.kind === "replaced" &&
          diff.previous!.delegatedFrom?.environmentId === diff.next!.delegatedFrom?.environmentId &&
          diff.previous!.delegatedFrom?.threadId === diff.next!.delegatedFrom?.threadId &&
          sameSubagentRequestFields(diff.previous!, diff.next!)))
    ) {
      let localsUnchanged = true;
      for (const [envId, prevLocal] of previousDelegatedLocalRequests) {
        if (get(localSubagentRequestsAtom(envId)) !== prevLocal) {
          localsUnchanged = false;
        }
      }
      if (previousExternalDelegatorThreads !== undefined) {
        for (const [envId, prevExternal] of previousExternalDelegatorThreads) {
          if (get(environmentThreadsAtom(envId)) !== prevExternal) {
            localsUnchanged = false;
          }
        }
      }
      if (localsUnchanged) {
        if (diff.kind === "replaced") delegatedTracker.acceptReplacement();
        return previousDelegatedRequests;
      }
    }

    delegatedTracker.commit(envIds);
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
      const threads = delegatedTracker.threadsAt(i);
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
    previousHadDelegatedTasks = tasksByDelegator.size > 0;
    if (tasksByDelegator.size === 0) {
      previousDelegatedLocalRequests = undefined;
      previousExternalDelegatorThreads = undefined;
      previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
      return previousDelegatedRequests;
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
    previousDelegatedLocalRequests = readLocalRequests;
    previousExternalDelegatorThreads = externalDelegatorThreads;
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

  let previousHasChildInputs = false;
  const hasChildInputsTracker = createEnvThreadsTracker();
  const hasChildThreadInputsAtom = Atom.make((get) => {
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = hasChildInputsTracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (diff.kind === "unchanged") {
      return previousHasChildInputs;
    }
    if (diff.kind === "replaced" && asksParent(diff.previous!) === asksParent(diff.next!)) {
      hasChildInputsTracker.acceptReplacement();
      return previousHasChildInputs;
    }
    hasChildInputsTracker.commit(envIds);
    for (let i = 0; i < envIds.length; i += 1) {
      if (hasChildInputsTracker.threadsAt(i).some(asksParent)) {
        previousHasChildInputs = true;
        return true;
      }
    }
    previousHasChildInputs = false;
    return false;
  }).pipe(Atom.withLabel("environment-has-child-thread-inputs"));

  let previousChildrenByParentKey:
    | Map<
        string,
        Array<{
          readonly environmentId: EnvironmentId;
          readonly thread: OrchestrationV2ThreadShell;
        }>
      >
    | undefined;
  const childrenByParentTracker = createEnvThreadsTracker();
  const childrenByParentKeyAtom = Atom.make((get) => {
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = childrenByParentTracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (previousChildrenByParentKey !== undefined) {
      if (diff.kind === "unchanged") {
        return previousChildrenByParentKey;
      }
      if (
        diff.kind === "replaced" &&
        childParentKey(diff.environmentId!, diff.previous!) === null &&
        childParentKey(diff.environmentId!, diff.next!) === null
      ) {
        childrenByParentTracker.acceptReplacement();
        return previousChildrenByParentKey;
      }
    }
    childrenByParentTracker.commit(envIds);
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
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      for (const thread of childrenByParentTracker.threadsAt(i)) {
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
    previousChildrenByParentKey = children;
    return children;
  }).pipe(Atom.withLabel("environment-children-by-parent-key"));

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript. A task
  // delegated to a linked environment is a child too, with its own subagents.
  const childThreadInputsAtomFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      if (!get(hasChildThreadInputsAtom)) {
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
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs:${key}`));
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
        const threads = get(environmentThreadsAtom(projectRef.environmentId));
        const subagentRequests = get(pendingSubagentRequestsAtom(projectRef.environmentId));
        const connectionPhase = get(input.connectionPhaseAtom(projectRef.environmentId));
        for (const ref of refs) {
          const key = threadKey(ref);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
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

  let previousThreadShellsOutput: ReadonlyArray<EnvironmentThreadShell> | undefined;
  let previousThreadShellsRemote: ReadonlySet<string> | undefined;
  const threadShellsTracker = createScopedListEnvTracker();
  const previousThreadShellsOffsets: number[] = [];
  const threadShellsAtom = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const remote = get(remoteWorkAtom);
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = threadShellsTracker.read(
      envIds,
      previousThreadShellsOutput !== undefined && previousThreadShellsRemote === remote,
      (environmentId) => get(pendingSubagentRequestsAtom(environmentId)),
      (environmentId) => get(input.connectionPhaseAtom(environmentId)),
      (environmentId) => get(environmentThreadsAtom(environmentId)),
    );
    if (diff.kind === "unchanged") return previousThreadShellsOutput!;
    if (diff.kind === "replaced") {
      threadShellsTracker.acceptReplacement();
      const nextScoped = scopedThread(
        diff.environmentId!,
        diff.next!,
        threadShellsTracker.requestsAt(diff.slot),
        threadShellsTracker.phaseAt(diff.slot),
        remote,
      );
      const outputIndex = previousThreadShellsOffsets[diff.slot]! + diff.replacedIndex;
      if (previousThreadShellsOutput![outputIndex] === nextScoped) {
        return previousThreadShellsOutput!;
      }
      previousThreadShellsOutput = replaceShellArrayItem(
        previousThreadShellsOutput!,
        outputIndex,
        nextScoped,
      );
      return previousThreadShellsOutput;
    }
    threadShellsTracker.commit(envIds);
    const next: EnvironmentThreadShell[] = [];
    previousThreadShellsOffsets.length = envIds.length;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      const subagentRequests = threadShellsTracker.requestsAt(i);
      const connectionPhase = threadShellsTracker.phaseAt(i);
      previousThreadShellsOffsets[i] = next.length;
      for (const thread of threadShellsTracker.threadsAt(i)) {
        next.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
      }
    }
    previousThreadShellsOutput = next;
    previousThreadShellsRemote = remote;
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
  const movedCopyTracker = createEnvThreadsTracker();
  let previousWatchedContinuations: Map<string, boolean> | undefined;
  const movedCopyKeysAtom = Atom.make((get) => {
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = movedCopyTracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (previousWatchedContinuations !== undefined) {
      if (
        diff.kind === "unchanged" ||
        (diff.kind === "replaced" &&
          diff.previous!.id === diff.next!.id &&
          sameData(diff.previous!.handoff, diff.next!.handoff))
      ) {
        let continuationsUnchanged = true;
        for (const [continuationKey, prevGone] of previousWatchedContinuations) {
          if (get(continuationGoneAtom(continuationKey)) !== prevGone) {
            continuationsUnchanged = false;
          }
        }
        if (continuationsUnchanged) {
          if (diff.kind === "replaced") movedCopyTracker.acceptReplacement();
          return previousMovedCopyKeys;
        }
      }
    }
    movedCopyTracker.commit(envIds);
    const threadsByEnv = new Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>();
    for (let i = 0; i < envIds.length; i += 1) {
      threadsByEnv.set(envIds[i]!, movedCopyTracker.threadsAt(i));
    }
    const watchedContinuations = new Map<string, boolean>();
    let next: Set<string> | undefined;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      for (const thread of movedCopyTracker.threadsAt(i)) {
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
    previousWatchedContinuations = watchedContinuations;
    if (next === undefined) {
      previousMovedCopyKeys = NO_HIDDEN_THREADS;
      return previousMovedCopyKeys;
    }
    if (next.size === previousMovedCopyKeys.size) {
      let same = true;
      for (const key of next) {
        if (!previousMovedCopyKeys.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return previousMovedCopyKeys;
    }
    previousMovedCopyKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-moved-copy-keys"));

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
  const quietThreadShellsAtom = (() => {
    let previousOutput: ReadonlyArray<EnvironmentThreadShell> | undefined;
    let previousHidden: ReadonlySet<string> | undefined;
    let previousMovedCopies: ReadonlySet<string> | undefined;
    let previousRemote: ReadonlySet<string> | undefined;
    let previousFilteredIndices: Array<Map<ThreadId, number>> | undefined;
    const tracker = createScopedListEnvTracker();
    const previousOffsets: number[] = [];
    return Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
      const hadSelf = Option.isSome(get.self());
      if (!hadSelf) {
        previousOutput = undefined;
        previousFilteredIndices = undefined;
      }
      const hidden = get(hiddenThreadKeysAtom);
      const movedCopies = get(movedCopyKeysAtom);
      const remote = get(remoteWorkAtom);
      const envIds = get(enabledEnvironmentIdsAtom);
      const diff = tracker.read(
        envIds,
        hadSelf &&
          previousOutput !== undefined &&
          previousHidden === hidden &&
          previousMovedCopies === movedCopies &&
          previousRemote === remote,
        (environmentId) => get(pendingSubagentRequestsAtom(environmentId)),
        (environmentId) => get(input.connectionPhaseAtom(environmentId)),
        (environmentId) => get(environmentThreadsAtom(environmentId)),
      );
      if (diff.kind === "unchanged") return previousOutput!;
      if (diff.kind === "replaced" && diff.previous!.id === diff.next!.id) {
        tracker.acceptReplacement();
        const nextThread = diff.next!;
        const outputIndex =
          previousFilteredIndices === undefined
            ? previousOffsets[diff.slot]! + diff.replacedIndex
            : previousFilteredIndices[diff.slot]?.get(nextThread.id);
        if (outputIndex === undefined) return previousOutput!;
        const held = previousOutput![outputIndex]!;
        if (
          sameQuietThread(held.source, nextThread, threadRuntimeIsActive(shellRuntime(nextThread)))
        ) {
          return previousOutput!;
        }
        const nextScoped = scopedThread(
          diff.environmentId!,
          nextThread,
          tracker.requestsAt(diff.slot),
          tracker.phaseAt(diff.slot),
          remote,
        );
        if (held === nextScoped || sameQuietThreadShell(held, nextScoped)) {
          return previousOutput!;
        }
        previousOutput = replaceShellArrayItem(previousOutput!, outputIndex, nextScoped);
        return previousOutput;
      }
      tracker.commit(envIds);
      const isFiltering = hidden.size > 0 || movedCopies.size > 0;
      const live: EnvironmentThreadShell[] = [];
      const filteredIndices = isFiltering
        ? new Array<Map<ThreadId, number>>(envIds.length)
        : undefined;
      previousOffsets.length = envIds.length;
      for (let i = 0; i < envIds.length; i += 1) {
        const environmentId = envIds[i]!;
        const subagentRequests = tracker.requestsAt(i);
        const connectionPhase = tracker.phaseAt(i);
        previousOffsets[i] = live.length;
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
        previousOutput !== undefined && previousOutput.length > 0
          ? reconcileQuietShells(previousOutput, live)
          : live;
      previousOutput = next;
      previousHidden = hidden;
      previousMovedCopies = movedCopies;
      previousRemote = remote;
      previousFilteredIndices = filteredIndices;
      return next;
    }).pipe(
      Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
      Atom.withLabel("environment-quiet-thread-shell-list"),
    );
  })();

  let previousDelegatedUnderParent: ReadonlySet<string> = NO_HIDDEN_THREADS;
  const delegatedUnderParentTracker = createEnvThreadsTracker();
  const delegatedUnderParentAtom = Atom.make((get) => {
    const envIds = get(enabledEnvironmentIdsAtom);
    const diff = delegatedUnderParentTracker.read(envIds, (environmentId) =>
      get(environmentThreadsAtom(environmentId)),
    );
    if (diff.kind === "unchanged") {
      return previousDelegatedUnderParent;
    }
    if (
      diff.kind === "replaced" &&
      diff.previous!.id === diff.next!.id &&
      (diff.previous!.archivedAt === null) === (diff.next!.archivedAt === null) &&
      diff.previous!.delegatedFrom?.environmentId === diff.next!.delegatedFrom?.environmentId &&
      diff.previous!.delegatedFrom?.threadId === diff.next!.delegatedFrom?.threadId
    ) {
      delegatedUnderParentTracker.acceptReplacement();
      return previousDelegatedUnderParent;
    }
    delegatedUnderParentTracker.commit(envIds);
    const threadsByEnv = new Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>();
    for (let i = 0; i < envIds.length; i += 1) {
      threadsByEnv.set(envIds[i]!, delegatedUnderParentTracker.threadsAt(i));
    }
    let next: Set<string> | undefined;
    for (let i = 0; i < envIds.length; i += 1) {
      const environmentId = envIds[i]!;
      for (const thread of delegatedUnderParentTracker.threadsAt(i)) {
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
      previousDelegatedUnderParent = NO_HIDDEN_THREADS;
      return previousDelegatedUnderParent;
    }
    if (next.size === previousDelegatedUnderParent.size) {
      let same = true;
      for (const key of next) {
        if (!previousDelegatedUnderParent.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return previousDelegatedUnderParent;
    }
    previousDelegatedUnderParent = next;
    return next;
  }).pipe(Atom.withLabel("environment-delegated-under-parent"));

  // Lists that arrange threads read navigationThreadShellsAtom; search paths read
  // liveNavigationThreadShellsAtom so open recency stays current while searching.
  const createNavigationThreadShellsAtom = (quiet: boolean, label: string) => {
    let previousOutput: ReadonlyArray<EnvironmentThreadShell> | undefined;
    let previousIndexByEnv: Array<Map<ThreadId, number>> | undefined;
    let previousUnderParent: ReadonlySet<string> | undefined;
    let previousHidden: ReadonlySet<string> | undefined;
    let previousMovedCopies: ReadonlySet<string> | undefined;
    let previousRemote: ReadonlySet<string> | undefined;
    const tracker = createScopedListEnvTracker();
    return Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
      const hadSelf = !quiet || Option.isSome(get.self());
      if (!hadSelf) {
        previousOutput = undefined;
        previousIndexByEnv = undefined;
      }
      const underParent = get(delegatedUnderParentAtom);
      const hidden = get(hiddenThreadKeysAtom);
      const liveDestinationCopies = get(movedCopyKeysAtom);
      const remote = get(remoteWorkAtom);
      const envIds = get(enabledEnvironmentIdsAtom);
      const diff = tracker.read(
        envIds,
        hadSelf &&
          previousOutput !== undefined &&
          previousIndexByEnv !== undefined &&
          previousUnderParent === underParent &&
          previousHidden === hidden &&
          previousMovedCopies === liveDestinationCopies &&
          previousRemote === remote,
        (environmentId) => get(pendingSubagentRequestsAtom(environmentId)),
        (environmentId) => get(input.connectionPhaseAtom(environmentId)),
        (environmentId) => get(environmentThreadsAtom(environmentId)),
      );
      if (diff.kind === "unchanged") return previousOutput!;
      if (diff.kind === "replaced") {
        const prevThread = diff.previous!;
        const nextThread = diff.next!;
        if (
          prevThread.id === nextThread.id &&
          (prevThread.archivedAt === null) === (nextThread.archivedAt === null) &&
          isListedThreadLineage(prevThread.lineage) === isListedThreadLineage(nextThread.lineage) &&
          prevThread.handoff?.state !== "departed" &&
          nextThread.handoff?.state !== "departed"
        ) {
          tracker.acceptReplacement();
          const navIdx = previousIndexByEnv![diff.slot]?.get(nextThread.id);
          if (navIdx === undefined) return previousOutput!;
          const held = previousOutput![navIdx]!;
          if (
            quiet &&
            sameQuietThread(
              held.source,
              nextThread,
              threadRuntimeIsActive(shellRuntime(nextThread)),
            )
          ) {
            return previousOutput!;
          }
          const nextScoped = scopedThread(
            diff.environmentId!,
            nextThread,
            tracker.requestsAt(diff.slot),
            tracker.phaseAt(diff.slot),
            remote,
          );
          if (held === nextScoped || (quiet && sameQuietThreadShell(held, nextScoped))) {
            return previousOutput!;
          }
          previousOutput = replaceShellArrayItem(previousOutput!, navIdx, nextScoped);
          return previousOutput;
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
        quiet && previousOutput !== undefined && previousOutput.length > 0
          ? reconcileQuietShells(previousOutput, live)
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
      previousOutput = next;
      previousIndexByEnv = indexByEnv;
      previousUnderParent = underParent;
      previousHidden = hidden;
      previousMovedCopies = liveDestinationCopies;
      previousRemote = remote;
      return next;
    }).pipe(Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>), Atom.withLabel(label));
  };

  const liveNavigationThreadShellsAtom = createNavigationThreadShellsAtom(
    false,
    "environment-live-navigation-thread-shells",
  );

  const navigationThreadShellsAtom = createNavigationThreadShellsAtom(
    true,
    "environment-navigation-thread-shells",
  );

  // Quiet subagent children grouped by parent thread; suppresses streaming ticks on running subagents.
  const subagentChildrenByParentAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    const quietThreads = quietRows(
      environmentThreadsAtom(environmentId),
      (thread) => thread.id,
      (before, after) => sameQuietThread(before, after, threadRuntimeIsActive(shellRuntime(after))),
    );
    let previousQuiet: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previousGrouped: Map<ThreadId, OrchestrationV2ThreadShell[]> | undefined;
    const grouped = Atom.make((get) => {
      const threads = get(quietThreads);
      if (previousQuiet !== undefined && previousGrouped !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousQuiet, threads);
        if (replacedIndex !== undefined) {
          const prevThread = previousQuiet[replacedIndex];
          const nextThread = threads[replacedIndex];
          if (
            prevThread !== undefined &&
            nextThread !== undefined &&
            !isSubagentChild(prevThread) &&
            !isSubagentChild(nextThread)
          ) {
            previousQuiet = threads;
            return previousGrouped;
          }
        }
      }
      previousQuiet = threads;
      const next = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of threads) {
        if (!isSubagentChild(thread)) continue;
        const parentId = thread.lineage.parentThreadId!;
        const existing = next.get(parentId);
        if (existing) existing.push(thread);
        else next.set(parentId, [thread]);
      }
      previousGrouped = next;
      return next;
    });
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
