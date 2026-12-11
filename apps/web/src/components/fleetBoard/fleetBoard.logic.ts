import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { type EnvironmentId, isHomeThreadId, isListedThreadLineage } from "@t3tools/contracts";
import {
  isFresherPullRequest,
  threadNeedsYou,
  threadStatusDigest,
  threadStatusPullRequests,
  threadStatusState,
  type ThreadNeedsYouKind,
  type ThreadStatusDigest,
  type ThreadStatusPullRequest,
  type ThreadStatusShell,
  type ThreadStatusState,
} from "@t3tools/shared/threadStatus";

export const FLEET_BOARD_MODES = ["hybrid", "kanban", "table"] as const;
export type FleetBoardMode = (typeof FLEET_BOARD_MODES)[number];

/** Where a thread's delivery is, left to right; the Kanban mode puts Needs you before them. */
export const FLEET_COLUMNS = ["working", "review", "shipping", "done"] as const;
export type FleetColumn = (typeof FLEET_COLUMNS)[number];
/** Cards a Hybrid column shows before "+N more", so the board fits above the fold. */
export const FLEET_COLUMN_CAP = 4;

export type FleetAttentionReason =
  | "approval"
  | "question"
  | "sign_in"
  | "guest_request"
  | "hanging"
  | "hanging_child"
  | "failed"
  | "pr_failing"
  | "pr_conflicting";

// Most urgent first: an agent blocked on the user, then a run that stopped, then PRs nobody fixes.
const ATTENTION_ORDER: ReadonlyArray<FleetAttentionReason> = [
  "approval",
  "question",
  "sign_in",
  "hanging",
  "hanging_child",
  "failed",
  "guest_request",
  "pr_failing",
  "pr_conflicting",
];

/** 1 coding, 2 verifying, 3 ready to land, 4 merged while still active, 5 complete. */
export type FleetDeliveryStage = 1 | 2 | 3 | 4 | 5;

const STAGE_COLUMN: Record<FleetDeliveryStage, FleetColumn> = {
  1: "working",
  2: "review",
  3: "shipping",
  4: "shipping",
  5: "done",
};

export type FleetFilter =
  | { readonly kind: "all" | "needs_you" | "hanging" | "open_prs" }
  | { readonly kind: "box"; readonly environmentId: EnvironmentId };

export interface FleetBox {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
}

export interface FleetChild {
  readonly thread: EnvironmentThreadShell;
  readonly state: ThreadStatusState;
  readonly silentMs: number | null;
  readonly stalled: boolean;
}

export interface FleetCard {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly digest: ThreadStatusDigest;
  readonly box: FleetBox;
  readonly projectName: string | null;
  readonly repository: string | null;
  readonly stage: FleetDeliveryStage;
  readonly column: FleetColumn;
  /** Why the user is needed, most urgent first; empty when nothing waits on them. */
  readonly attention: ReadonlyArray<FleetAttentionReason>;
  readonly children: ReadonlyArray<FleetChild>;
  readonly pullRequests: ReadonlyArray<ThreadStatusPullRequest>;
  readonly openPullRequests: ReadonlyArray<ThreadStatusPullRequest>;
}

const AT_REST_STATES: ReadonlySet<ThreadStatusState> = new Set(["idle", "stopped", "failed"]);

function fleetCardAtRest(card: Pick<FleetCard, "digest">): boolean {
  return AT_REST_STATES.has(card.digest.state);
}

/** Which of Stop, Settle and Archive apply to a thread as it is now. */
export function fleetCardActions(card: Pick<FleetCard, "digest" | "thread">) {
  return {
    stop: threadRuntimeIsActive(card.thread.runtime),
    settle: fleetCardAtRest(card),
    archive: threadRuntimeCanArchive(card.thread.runtime),
  };
}

export type FleetPullRequestStatus =
  | "draft"
  | "merged"
  | "closed"
  | "conflicting"
  | "failing"
  | "pending"
  | "changes_requested"
  | "ready"
  | "open";

/** The one fact about a PR worth a badge, most blocking first. */
export function fleetPullRequestStatus(
  pullRequest: ThreadStatusPullRequest,
): FleetPullRequestStatus {
  if (pullRequest.state === "merged") return "merged";
  if (pullRequest.state === "closed") return "closed";
  if (pullRequest.draft) return "draft";
  if (pullRequest.conflicting) return "conflicting";
  if (pullRequest.checks === "failing") return "failing";
  if (pullRequest.review === "changes-requested") return "changes_requested";
  if (pullRequest.checks === "pending") return "pending";
  return pullRequestReady(pullRequest) ? "ready" : "open";
}

const CHILD_STATE_ORDER: Record<ThreadStatusState, number> = {
  needs_you: 1,
  failed: 2,
  working: 3,
  waiting: 4,
  stopped: 5,
  idle: 6,
};

function childOrder(child: FleetChild): number {
  return child.stalled ? 0 : CHILD_STATE_ORDER[child.state];
}

const SUBAGENT_ASKS: Record<
  NonNullable<EnvironmentThreadShell["pendingSubagentRequest"]>,
  ThreadNeedsYouKind
> = {
  approval: "approval",
  user_input: "question",
};

function scopedKey(environmentId: EnvironmentId, threadId: string): string {
  return `${environmentId}\u0000${threadId}`;
}

/** Listed top-level threads the user has not settled; subagents show under their lead. */
function isFleetThread(
  thread: EnvironmentThreadShell,
  options: { readonly now: string; readonly includeSnoozed: boolean },
): boolean {
  return (
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.settledAt === null &&
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null &&
    !isHomeThreadId(thread.id) &&
    (options.includeSnoozed || !effectiveSnoozed(thread, { now: options.now }))
  );
}

function pullRequestReady(pullRequest: ThreadStatusPullRequest): boolean {
  return (
    !pullRequest.draft &&
    !pullRequest.conflicting &&
    pullRequest.review !== "changes-requested" &&
    pullRequest.review !== "review-required" &&
    (pullRequest.checks === "passing" ||
      (pullRequest.checks === null && pullRequest.review === "approved"))
  );
}

// A failed run has not finished its work, so only these count as done.
const FINISHED_STATES: ReadonlySet<ThreadStatusState> = new Set(["idle", "stopped"]);

function fleetDeliveryStage(
  digest: ThreadStatusDigest,
  pullRequests: ReadonlyArray<ThreadStatusPullRequest>,
): FleetDeliveryStage {
  const open = pullRequests.filter((pullRequest) => pullRequest.state === "open");
  if (open.length > 0) return open.every(pullRequestReady) ? 3 : 2;
  const finished = FINISHED_STATES.has(digest.state);
  if (pullRequests.some((pullRequest) => pullRequest.state === "merged")) {
    return finished ? 5 : 4;
  }
  if (finished) return 5;
  return digest.state === "waiting" ? 2 : 1;
}

function attentionReasons(
  thread: EnvironmentThreadShell,
  digest: ThreadStatusDigest,
  openPullRequests: ReadonlyArray<ThreadStatusPullRequest>,
): ReadonlyArray<FleetAttentionReason> {
  const ask =
    threadNeedsYou(thread.source) ??
    (thread.pendingSubagentRequest == null ? null : SUBAGENT_ASKS[thread.pendingSubagentRequest]);
  // A PR on a thread that still works or waits on a watch is the agent's to fix, not the user's.
  const unattended = AT_REST_STATES.has(digest.state);
  const reasons: Record<FleetAttentionReason, boolean> = {
    approval: ask === "approval",
    question: ask === "question",
    sign_in: ask === "sign_in",
    guest_request: (thread.pendingGuestMessageCount ?? 0) > 0,
    hanging: digest.stalledReason === "thread_silent",
    hanging_child: digest.children.stalled > 0,
    failed: digest.state === "failed",
    pr_failing:
      unattended && openPullRequests.some((pullRequest) => pullRequest.checks === "failing"),
    pr_conflicting: unattended && openPullRequests.some((pullRequest) => pullRequest.conflicting),
  };
  return ATTENTION_ORDER.filter((reason) => reasons[reason]);
}

function repositoryLabel(project: EnvironmentProject | undefined): string | null {
  const identity = project?.repositoryIdentity;
  if (identity == null) return null;
  if (identity.displayName !== undefined) return identity.displayName;
  if (identity.owner !== undefined && identity.name !== undefined) {
    return `${identity.owner}/${identity.name}`;
  }
  return identity.name ?? null;
}

function subagentParentKey(thread: EnvironmentThreadShell): string | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (
    thread.lineage.parentThreadId !== null &&
    thread.lineage.relationshipToParent === "subagent"
  ) {
    return scopedKey(thread.environmentId, thread.lineage.parentThreadId);
  }
  if (thread.delegatedFrom != null) {
    return scopedKey(thread.delegatedFrom.environmentId, thread.delegatedFrom.threadId);
  }
  return null;
}

function collectDescendants(
  rootKey: string,
  childrenByParent: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>,
): ReadonlyArray<EnvironmentThreadShell> {
  const seen = new Set<string>([rootKey]);
  const queue = [rootKey];
  const descendants: Array<EnvironmentThreadShell> = [];
  for (const current of queue) {
    for (const child of childrenByParent.get(current) ?? []) {
      const childKey = scopedKey(child.environmentId, child.id);
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      descendants.push(child);
      queue.push(childKey);
    }
  }
  return descendants;
}

function isThreadLive(thread: EnvironmentThreadShell, boxConnected: boolean): boolean {
  return (
    boxConnected && (thread.connectionPhase === undefined || thread.connectionPhase === "connected")
  );
}

/**
 * A cached shell from an offline box stops receiving updates; dropping its `updatedAt` keeps
 * elapsed client time from misreading connection loss as a hang.
 */
function shellForDigest(thread: EnvironmentThreadShell, boxConnected: boolean): ThreadStatusShell {
  return isThreadLive(thread, boxConnected)
    ? thread.source
    : { ...thread.source, updatedAt: undefined };
}

function childStateIsActive(state: ThreadStatusState): boolean {
  return state === "working" || state === "waiting" || state === "needs_you";
}

export function buildFleetCards(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly boxes: ReadonlyArray<FleetBox>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly nowMs: number;
  readonly clockMs?: (environmentId: EnvironmentId) => number;
  readonly includeSnoozed: boolean;
}): ReadonlyArray<FleetCard> {
  const clockMs = input.clockMs ?? (() => input.nowMs);
  const childrenByParent = new Map<string, Array<EnvironmentThreadShell>>();
  for (const thread of input.threads) {
    const key = subagentParentKey(thread);
    if (key === null) continue;
    childrenByParent.set(key, [...(childrenByParent.get(key) ?? []), thread]);
  }
  const boxById = new Map(input.boxes.map((box) => [box.environmentId, box]));
  const projectByKey = new Map(
    input.projects.map((project) => [scopedKey(project.environmentId, project.id), project]),
  );

  const cards = input.threads
    .filter((thread) =>
      isFleetThread(thread, {
        now: new Date(clockMs(thread.environmentId)).toISOString(),
        includeSnoozed: input.includeSnoozed,
      }),
    )
    .map((thread): FleetCard => {
      const box = boxById.get(thread.environmentId) ?? {
        environmentId: thread.environmentId,
        label: thread.environmentId,
        connected: false,
      };
      const childShells = collectDescendants(
        scopedKey(thread.environmentId, thread.id),
        childrenByParent,
      );
      const childHasRunning = (child: EnvironmentThreadShell): boolean =>
        collectDescendants(scopedKey(child.environmentId, child.id), childrenByParent).some(
          (grandchild) => childStateIsActive(threadStatusState(grandchild.source)),
        );
      const threadNowMs = clockMs(thread.environmentId);
      const digest = threadStatusDigest({
        shell: shellForDigest(thread, box.connected),
        children: childShells.map((child) => ({
          shell: shellForDigest(child, boxById.get(child.environmentId)?.connected ?? false),
          nowMs: clockMs(child.environmentId),
          hasRunningChildren: childHasRunning(child),
        })),
        nowMs: threadNowMs,
      });
      const children = childShells
        .map((child): FleetChild => {
          const hasRunningChildren = childHasRunning(child);
          const own = threadStatusDigest({
            shell: shellForDigest(child, boxById.get(child.environmentId)?.connected ?? false),
            nowMs: clockMs(child.environmentId),
          });
          return {
            thread: child,
            state: own.state === "idle" && hasRunningChildren ? "waiting" : own.state,
            silentMs: own.silentMs,
            stalled: !hasRunningChildren && own.stalledReason === "thread_silent",
          };
        })
        .toSorted((left, right) => childOrder(left) - childOrder(right));
      const pullRequests = threadStatusPullRequests(thread.source, threadNowMs - input.nowMs);
      const openPullRequests = pullRequests.filter((pullRequest) => pullRequest.state === "open");
      const project = projectByKey.get(scopedKey(thread.environmentId, thread.projectId));
      const stage = fleetDeliveryStage(digest, pullRequests);
      return {
        key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        thread,
        digest,
        box,
        projectName: project?.title ?? null,
        repository: repositoryLabel(project),
        stage,
        column: STAGE_COLUMN[stage],
        attention: attentionReasons(thread, digest, openPullRequests),
        children,
        pullRequests,
        openPullRequests,
      };
    });
  return cards.toSorted((left, right) =>
    right.thread.updatedAt.localeCompare(left.thread.updatedAt),
  );
}

function matchesFilter(card: FleetCard, filter: FleetFilter): boolean {
  switch (filter.kind) {
    case "all":
      return true;
    case "needs_you":
      return card.attention.length > 0;
    case "hanging":
      return card.digest.stalled;
    case "open_prs":
      return card.openPullRequests.length > 0;
    case "box":
      return card.thread.environmentId === filter.environmentId;
  }
}

function searchText(card: FleetCard): string {
  return [
    card.thread.title,
    card.digest.goal,
    card.digest.next,
    card.digest.status,
    card.projectName,
    card.repository,
    card.box.label,
  ]
    .filter((part) => part !== null)
    .join("\n")
    .toLowerCase();
}

export function filterFleetCards(
  cards: ReadonlyArray<FleetCard>,
  filter: FleetFilter,
  query: string,
): ReadonlyArray<FleetCard> {
  const needle = query.trim().toLowerCase();
  return cards.filter(
    (card) =>
      matchesFilter(card, filter) && (needle.length === 0 || searchText(card).includes(needle)),
  );
}

export interface FleetLayout {
  /** Cards with a reason the user is needed, most urgent first. */
  readonly needsYou: ReadonlyArray<FleetCard>;
  /** Every other card, each in exactly one column. */
  readonly columns: Record<FleetColumn, ReadonlyArray<FleetCard>>;
}

export function layoutFleetCards(cards: ReadonlyArray<FleetCard>): FleetLayout {
  const columns: Record<FleetColumn, Array<FleetCard>> = {
    working: [],
    review: [],
    shipping: [],
    done: [],
  };
  const needsYou: Array<FleetCard> = [];
  for (const card of cards) {
    if (card.attention.length > 0) needsYou.push(card);
    else columns[card.column].push(card);
  }
  const urgency = (card: FleetCard) => ATTENTION_ORDER.indexOf(card.attention[0]!);
  return { needsYou: needsYou.toSorted((left, right) => urgency(left) - urgency(right)), columns };
}

export interface FleetBoxSummary {
  readonly box: FleetBox;
  readonly threads: number;
  readonly active: number;
  readonly hanging: number;
}

export interface FleetTelemetry {
  readonly boxes: ReadonlyArray<FleetBoxSummary>;
  readonly working: number;
  readonly waiting: number;
  readonly hanging: number;
  readonly needsYou: number;
  readonly pullRequests: {
    readonly open: number;
    readonly passing: number;
    readonly failing: number;
    readonly pending: number;
    readonly conflicting: number;
    /** Unique open pull requests that are failing checks or conflicting. */
    readonly red: number;
  };
}

export function fleetTelemetry(
  cards: ReadonlyArray<FleetCard>,
  boxes: ReadonlyArray<FleetBox>,
): FleetTelemetry {
  const byBox = new Map(
    boxes.map((box) => [box.environmentId, { box, threads: 0, active: 0, hanging: 0 }]),
  );
  const totals = { working: 0, waiting: 0, hanging: 0, needsYou: 0 };
  const pullRequests = { open: 0, passing: 0, failing: 0, pending: 0, conflicting: 0, red: 0 };
  const freshestPullRequests = new Map<string, ThreadStatusPullRequest>();
  for (const card of cards) {
    const summary = byBox.get(card.box.environmentId) ?? {
      box: card.box,
      threads: 0,
      active: 0,
      hanging: 0,
    };
    byBox.set(card.box.environmentId, summary);
    summary.threads += 1;
    if (!fleetCardAtRest(card)) summary.active += 1;
    if (card.digest.stalled) {
      summary.hanging += 1;
      totals.hanging += 1;
    }
    if (card.digest.state === "working") totals.working += 1;
    if (card.digest.state === "waiting") totals.waiting += 1;
    if (card.attention.length > 0) totals.needsYou += 1;
    for (const pullRequest of card.pullRequests) {
      const previous = freshestPullRequests.get(pullRequest.key);
      if (previous === undefined || isFresherPullRequest(pullRequest, previous)) {
        freshestPullRequests.set(pullRequest.key, pullRequest);
      }
    }
  }
  for (const pullRequest of freshestPullRequests.values()) {
    if (pullRequest.state !== "open") continue;
    pullRequests.open += 1;
    if (pullRequest.checks !== null) pullRequests[pullRequest.checks] += 1;
    if (pullRequest.conflicting) pullRequests.conflicting += 1;
    if (pullRequest.checks === "failing" || pullRequest.conflicting) pullRequests.red += 1;
  }
  return { boxes: [...byBox.values()], ...totals, pullRequests };
}
