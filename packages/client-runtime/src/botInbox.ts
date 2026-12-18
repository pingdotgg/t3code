import {
  BOT_ROUTER_INBOX_KIND_PRIORITY,
  type BotRouterInboxItem,
  type BotRouterInboxItemKind,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type EnvironmentId,
  type OrchestrationV2ShellThreadStatus,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { mSource, msg, part, plural, type M, type Msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./state/models.ts";

/** The Bot surface's views, shared by the route, page, and mobile screen. */
export const BOT_SUPERVISION_VIEWS = ["router", "lanes", "watchdog", "ledger"] as const;
export type BotSupervisionView = (typeof BOT_SUPERVISION_VIEWS)[number];

/** One label per inbox kind, so web and mobile never drift. */
export const BOT_ROUTER_INBOX_KIND_LABELS: Readonly<Record<BotRouterInboxItemKind, string | Msg>> =
  {
    approval: msg`Approval`,
    user_input: msg`Question`,
    milestone_ready: msg`Milestone`,
    watchdog_circuit_open: msg`Auto-retry paused`,
    watchdog_confirmation: msg`Needs confirmation`,
    lane_attention: msg`Supervision`,
    mention: msg`Mention`,
    delivery_attention: msg({
      context: "bot inbox label for a pending delivery confirmation or blocker",
    })`Delivery check`,
    issue_create_confirm: msg`Create issue`,
    triage_proposal: msg({
      context: "bot inbox label for a newly triaged issue proposal",
    })`New issue`,
  };

/** Low-urgency status notifications that fold per thread rather than competing with blockers. */
function isBotUpdateInboxKind(kind: BotRouterInboxItemKind): boolean {
  return kind === "milestone_ready" || kind === "mention";
}

export interface BotRouterUpdateGroup {
  readonly key: string;
  readonly targetThreadId: ThreadId | null;
  readonly targetTitle: string;
  readonly laneThreadId: ThreadId | null;
  readonly latestCreatedAt: string;
  readonly items: readonly BotRouterInboxItem[];
  readonly itemIds: readonly string[];
  readonly milestoneCount: number;
  readonly mentionCount: number;
}

export interface BotRouterInboxBuckets {
  /** Decisions and blockers that require explicit human confirmation or input. */
  readonly needsYou: readonly BotRouterInboxItem[];
  /** Milestone and mention notifications grouped per thread to eliminate duplicate stacks. */
  readonly updates: readonly BotRouterUpdateGroup[];
}

export interface BotHeaderBadgeState {
  readonly count: number;
  readonly urgent: boolean;
  readonly danger: boolean;
}

/**
 * Unresolved high-signal items, most urgent first; resolved items are dropped. The rank comes
 * from the shared contract constant so the server, web, and mobile agree on one order.
 */
export function rankBotRouterInboxItems(
  items: readonly BotRouterInboxItem[],
): BotRouterInboxItem[] {
  return items
    .filter((item) => item.resolvedAt === null)
    .sort((left, right) => {
      const rankDelta =
        BOT_ROUTER_INBOX_KIND_PRIORITY[left.kind] - BOT_ROUTER_INBOX_KIND_PRIORITY[right.kind];
      if (rankDelta !== 0) return rankDelta;
      return right.createdAt.localeCompare(left.createdAt);
    });
}

/**
 * Splits ranked inbox items into actionable blockers (`needsYou`) and per-thread grouped updates
 * (`milestone_ready` + `mention`), so repeated mentions on one thread collapse to one row.
 */
export function partitionBotRouterInboxItems(
  items: readonly BotRouterInboxItem[],
): BotRouterInboxBuckets {
  const ranked = rankBotRouterInboxItems(items);
  const needsYou: BotRouterInboxItem[] = [];
  const updateGroups = new Map<
    string,
    {
      targetThreadId: ThreadId | null;
      targetTitle: string;
      laneThreadId: ThreadId | null;
      latestCreatedAt: string;
      items: BotRouterInboxItem[];
      milestoneCount: number;
      mentionCount: number;
    }
  >();

  for (const item of ranked) {
    if (!isBotUpdateInboxKind(item.kind)) {
      needsYou.push(item);
      continue;
    }
    const key = item.targetThreadId !== null ? `thread:${item.targetThreadId}` : `item:${item.id}`;
    const existing = updateGroups.get(key);
    if (existing === undefined) {
      updateGroups.set(key, {
        targetThreadId: item.targetThreadId,
        targetTitle: item.targetTitle,
        laneThreadId: item.laneThreadId,
        latestCreatedAt: item.createdAt,
        items: [item],
        milestoneCount: item.kind === "milestone_ready" ? 1 : 0,
        mentionCount: item.kind === "mention" ? 1 : 0,
      });
      continue;
    }
    existing.items.push(item);
    if (item.createdAt.localeCompare(existing.latestCreatedAt) > 0) {
      existing.latestCreatedAt = item.createdAt;
      if (item.targetTitle.trim() !== "") existing.targetTitle = item.targetTitle;
    }
    if (existing.targetTitle.trim() === "" && item.targetTitle.trim() !== "") {
      existing.targetTitle = item.targetTitle;
    }
    if (existing.laneThreadId === null && item.laneThreadId !== null) {
      existing.laneThreadId = item.laneThreadId;
    }
    if (item.kind === "milestone_ready") existing.milestoneCount += 1;
    if (item.kind === "mention") existing.mentionCount += 1;
  }

  const updates: BotRouterUpdateGroup[] = Array.from(updateGroups.entries())
    .map(([key, group]) => ({
      key,
      targetThreadId: group.targetThreadId,
      targetTitle: group.targetTitle,
      laneThreadId: group.laneThreadId,
      latestCreatedAt: group.latestCreatedAt,
      items: group.items,
      itemIds: group.items.map((entry) => entry.id),
      milestoneCount: group.milestoneCount,
      mentionCount: group.mentionCount,
    }))
    .sort((left, right) => right.latestCreatedAt.localeCompare(left.latestCreatedAt));

  return { needsYou, updates };
}

/** Badge summary for collapsed or narrow panel toggles: counts unique decision cards + update groups. */
export function resolveBotHeaderBadgeState(buckets: BotRouterInboxBuckets): BotHeaderBadgeState {
  const count = buckets.needsYou.length + buckets.updates.length;
  const danger = buckets.needsYou.some((item) => item.kind === "watchdog_circuit_open");
  const urgent = buckets.needsYou.length > 0;
  return { count, urgent, danger };
}

const STARTER_MEMORY_BOILERPLATE =
  /^(?:Persistent coordination notes|\(Record user|\(Track ongoing)/i;

/** Extracts concise bullet lines from `MEMORY.md` for the numbered preview list in the right panel. */
export function parseBotMemoryEntries(content: string): readonly string[] {
  const entries: string[] = [];
  for (const rawLine of content.replaceAll("\r\n", "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || /^[-*_]{3,}$/.test(trimmed)) continue;
    const stripped = trimmed.replace(/^(?:[-*+]\s+|\d+\.\s+)/, "").trim();
    if (stripped.length === 0 || STARTER_MEMORY_BOILERPLATE.test(stripped)) continue;
    entries.push(stripped);
  }
  return entries;
}

/** Extracts non-empty instruction lines for the standing instructions preview. */
export function parseBotInstructionBullets(instructions: string): readonly string[] {
  const lines: string[] = [];
  for (const rawLine of instructions.replaceAll("\r\n", "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const stripped = trimmed.replace(/^(?:[-*+]\s+|\d+\.\s+)/, "").trim();
    if (stripped.length > 0) lines.push(stripped);
  }
  return lines;
}

/** The one decision a Router card offers; `null` when the reader can only open or dismiss it. */
export type BotInboxPrimaryActionKind =
  | "approve"
  | "start_lane"
  | "continue_thread"
  | "clarify"
  | "add_todo"
  | "ignore"
  | "confirm_scope"
  | "create_mcm"
  | "refresh_delivery"
  | "confirm_create"
  | "recover_now"
  | "reset_circuit";

/** Every action a card can run, including the icon-only dismiss. */
export type BotInboxActionKind =
  | BotInboxPrimaryActionKind
  | "dismiss"
  | "skip_release"
  | "decline"
  | "answer_user_input"
  | "mute_1h";

export interface BotInboxPrimaryPermissions {
  readonly canAct: boolean;
  readonly canMutateWorkItem: boolean;
  readonly canRefreshDelivery: boolean;
  readonly canConfirmIssueCreate: boolean;
  readonly canActOnTriage: boolean;
  readonly canCreateMcm?: boolean;
  readonly canRespondToRuntimeRequest?: boolean;
}

/**
 * Live-derived requests, deliveries, and persisted triage cards are not dismissed through the
 * generic inbox dismiss RPC (triage uses its own ignore flow; requests and deliveries clear live).
 */
export function canDismissBotRouterInboxItem(item: Pick<BotRouterInboxItem, "kind">): boolean {
  return (
    item.kind !== "approval" &&
    item.kind !== "user_input" &&
    item.kind !== "delivery_attention" &&
    item.kind !== "triage_proposal"
  );
}

/**
 * Web and mobile must agree on which single action is primary for a card. Kept pure so both
 * surfaces render the same hierarchy without comparing translated labels.
 */
export function resolveBotInboxPrimaryKind(
  item: BotRouterInboxItem,
  permissions: BotInboxPrimaryPermissions,
  options?: { readonly selectedProjectId?: ProjectId | undefined },
): BotInboxPrimaryActionKind | null {
  if (
    item.kind === "approval" &&
    item.approval?.responseCapability === "live" &&
    (permissions.canRespondToRuntimeRequest ?? false) &&
    (item.requestThreadId ?? item.targetThreadId) !== null
  ) {
    return "approve";
  }
  if (item.kind === "watchdog_circuit_open" && permissions.canAct && item.targetThreadId !== null) {
    return "reset_circuit";
  }
  if (item.kind === "watchdog_confirmation" && permissions.canAct && item.targetThreadId !== null) {
    return "recover_now";
  }
  if (item.kind === "delivery_attention" && item.delivery !== undefined) {
    if (item.delivery.canConfirmScope && permissions.canMutateWorkItem) return "confirm_scope";
    if (
      item.delivery.activeMcmThreadId !== undefined ||
      (item.delivery.canCreateMcm === true &&
        (permissions.canCreateMcm ??
          (permissions.canMutateWorkItem && permissions.canRefreshDelivery)))
    ) {
      return "create_mcm";
    }
    if (item.delivery.canRefreshDelivery && permissions.canRefreshDelivery) {
      return "refresh_delivery";
    }
    return null;
  }
  if (item.kind === "issue_create_confirm" && permissions.canConfirmIssueCreate) {
    return "confirm_create";
  }
  if (item.kind === "triage_proposal" && item.triage !== undefined && permissions.canActOnTriage) {
    const matchedThread = item.triage.matchedThread;
    if (matchedThread === undefined) return "start_lane";
    if (
      options?.selectedProjectId !== undefined &&
      options.selectedProjectId !== matchedThread.projectId
    ) {
      return "start_lane";
    }
    return "continue_thread";
  }
  return null;
}

/** Shared primary action copy, so web and mobile never duplicate the label switches. */
export function formatBotInboxPrimaryActionLabel(
  kind: BotInboxPrimaryActionKind,
  item: BotRouterInboxItem,
  resolve: M = mSource,
): string {
  switch (kind) {
    case "approve":
      return resolve(msg({ context: "verb, allows a pending permission request" })`Allow`);
    case "reset_circuit":
      return resolve(msg`Resume & retry`);
    case "recover_now":
      return resolve(msg`Recover now`);
    case "confirm_scope":
      return resolve(msg`Confirm scope`);
    case "create_mcm":
      return item.delivery?.activeMcmThreadId !== undefined
        ? resolve(msg`Open MCM session`)
        : resolve(msg`Create MCM`);
    case "refresh_delivery":
      return resolve(msg`Refresh delivery`);
    case "confirm_create":
      return resolve(msg`Confirm create`);
    case "continue_thread":
      return resolve(
        msg({
          context: "continue a triaged issue in an existing active coding thread",
        })`Continue thread`,
      );
    case "start_lane":
      return resolve(msg({ context: "start a coding thread for a triaged issue" })`Start thread`);
    case "clarify":
      return resolve(msg`Clarify`);
    case "add_todo":
      return resolve(msg`Save to To do`);
    case "ignore":
      return resolve(msg`Ignore`);
  }
}

export function formatBotInboxSettledActionLabel(
  kind: BotInboxActionKind,
  resolve: M = mSource,
): string {
  switch (kind) {
    case "approve":
      return resolve(msg`Allowed`);
    case "decline":
      return resolve(msg`Declined`);
    case "answer_user_input":
      return resolve(msg`Answered`);
    case "mute_1h":
      return resolve(msg`Muted for 1h`);
    case "reset_circuit":
      return resolve(msg`Resumed auto-retry`);
    case "recover_now":
      return resolve(msg`Recovery started`);
    case "confirm_scope":
      return resolve(msg`Scope confirmed`);
    case "create_mcm":
      return resolve(msg`MCM plan created`);
    case "skip_release":
      return resolve(msg`Skipped release`);
    case "refresh_delivery":
      return resolve(msg`Refreshed delivery`);
    case "confirm_create":
      return resolve(msg`Issue created`);
    case "continue_thread":
      return resolve(msg`Continued in thread`);
    case "start_lane":
      return resolve(msg`Started thread`);
    case "clarify":
      return resolve(msg`Clarification queued`);
    case "add_todo":
      return resolve(msg`Saved to To do`);
    case "ignore":
      return resolve(msg`Ignored`);
    case "dismiss":
      return resolve(msg`Dismissed`);
  }
}

/** Pending decision count shared by sidebar, topbar, mobile tab, banner, and inspector badges. */
export function resolveBotPendingDecisionCount(
  overview: BotRouterOverviewSnapshot | null | undefined,
): number {
  if (overview === null || overview === undefined || !Array.isArray(overview.inboxItems)) return 0;
  return partitionBotRouterInboxItems(overview.inboxItems).needsYou.length;
}

/** `ONES #2048001 · <title>` for a triage item, `ONES #42 · <title>` for a delivery item. */
export function formatBotInboxSubject(item: BotRouterInboxItem): string {
  const tracker = item.triage?.tracker ?? item.delivery?.provider ?? null;
  const label = tracker === null ? null : formatIssueTrackerLabel(tracker);
  if (item.triage !== undefined) {
    return `${label ?? ""} ${item.triage.displayKey} · ${item.targetTitle}`.trim();
  }
  if (item.delivery !== undefined) {
    return `${label ?? ""} #${item.delivery.issueId} · ${item.targetTitle}`.trim();
  }
  return item.targetTitle;
}

/** Product label for every supported issue tracker, shared by web and mobile cards. */
export function formatIssueTrackerLabel(tracker: string): string {
  if (tracker === "meituan") return "ONES";
  if (tracker === "github") return "GitHub";
  if (tracker === "gitlab") return "GitLab";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- tracker product name
  if (tracker === "linear") return "Linear";
  return tracker;
}

function formatWatchdogFaultKind(
  kind: NonNullable<BotRouterInboxItem["watchdog"]>["faultKind"],
  resolve: M,
): string | null {
  switch (kind) {
    case "restart_orphan":
      return resolve(msg`the interrupted task could not be resumed automatically`);
    case "silent_stall":
      return resolve(msg`the task stopped making progress`);
    case "queue_stuck":
      return resolve(msg`the task stayed queued without starting`);
    case "zombie_subagent":
      return resolve(msg`a background subagent stopped reporting back`);
    case "bot_self_unhealthy":
      return resolve(msg`the Bot could not recover itself`);
    case "repeated_failure":
      return resolve(msg`the same failure repeated`);
    default:
      return null;
  }
}

/** Localized delivery/summary copy shared by web and mobile cards. */
export function formatBotInboxSummary(item: BotRouterInboxItem, resolve: M = mSource): string {
  switch (item.kind) {
    case "delivery_attention": {
      const delivery = item.delivery;
      if (delivery !== undefined) {
        const issueId = delivery.issueId;
        const merged = delivery.mergedPullRequests;
        const required = delivery.requiredPullRequests;
        const changed = delivery.changedServices;
        const error = delivery.errorDetail?.trim();
        const hasError = error !== undefined && error.length > 0;
        switch (delivery.reason) {
          case "needs_confirmation":
            if (delivery.provider === "meituan" && changed === 0) {
              return resolve(
                msg`Confirm PR-only delivery for #${{ issueId }} (${{ merged }}/${{ required }} PRs merged, no MCM services).`,
              );
            }
            if (delivery.provider === "meituan") {
              return resolve(
                msg`Confirm delivery scope for #${{ issueId }}: ${plural(
                  { prCount: required },
                  {
                    one: part`${{ prCount: required }} PR`,
                    other: part`${{ prCount: required }} PRs`,
                  },
                )} and ${plural(
                  { serviceCount: changed },
                  {
                    one: part`${{ serviceCount: changed }} changed service`,
                    other: part`${{ serviceCount: changed }} changed services`,
                  },
                )}.`,
              );
            }
            return resolve(
              msg`Confirm delivery scope for #${{ issueId }}: ${plural(
                { count: required },
                {
                  one: part`${{ count: required }} PR`,
                  other: part`${{ count: required }} PRs`,
                },
              )}.`,
            );
          case "awaiting_plan":
            if (delivery.activeMcmThreadId !== undefined) {
              return resolve(
                msg`An MCM plan session is running for #${{ issueId }}; open the session or skip release to finish.`,
              );
            }
            return resolve(
              msg`All required PRs for #${{ issueId }} are merged; create an MCM plan for ${plural(
                { count: changed },
                {
                  one: part`${{ count: changed }} service`,
                  other: part`${{ count: changed }} services`,
                },
              )} or skip release to finish.`,
            );
          case "missing_completion_state":
            return resolve(
              msg`All delivery steps for #${{ issueId }} are complete, but the ONES completion state is missing. Choose a completed state to finish.`,
            );
          case "sync_error":
            return hasError
              ? resolve(msg`Delivery sync failed for #${{ issueId }}: ${{ error }}`)
              : resolve(msg`Delivery sync failed for #${{ issueId }}.`);
          case "delivery_exception":
            return hasError
              ? resolve(msg`Delivery exception on #${{ issueId }}: ${{ error }}`)
              : resolve(msg`Delivery sync reported an exception for #${{ issueId }}.`);
        }
      }
      return item.summary.trim() || item.detail?.trim() || "";
    }
    case "approval": {
      const approval = item.approval;
      const reason = approval?.reason?.trim() ?? "";
      if (reason.length > 0) {
        const appName = approval?.appName?.trim();
        if (appName !== undefined && appName.length > 0) {
          return resolve(msg`${{ appName }}: ${{ reason }}`);
        }
        return reason;
      }
      switch (approval?.requestKind) {
        case "command":
          return resolve(msg`Requests approval to run a command.`);
        case "file-read":
        case "file-change":
          return resolve(msg`Requests approval to access or modify files.`);
        default:
          return resolve(msg`Waiting for your approval to continue.`);
      }
    }
    case "user_input": {
      const question = item.userInput?.questions[0]?.question?.trim();
      return question !== undefined && question.length > 0
        ? question
        : resolve(msg`Waiting for your answer to continue.`);
    }
    case "triage_proposal": {
      const problemSummary = item.triage?.problemSummary?.trim();
      if (problemSummary !== undefined && problemSummary.length > 0) return problemSummary;
      const key = item.triage?.displayKey ?? item.targetTitle;
      return resolve(msg`New issue ${{ key }} is ready for triage.`);
    }
    case "issue_create_confirm": {
      const issueCreate = item.issueCreate;
      if (issueCreate !== undefined) {
        const tracker = formatIssueTrackerLabel(issueCreate.tracker);
        const scope = issueCreate.scope?.trim();
        if (scope !== undefined && scope.length > 0) {
          return resolve(
            msg`Confirm creating ${{ tracker }} issue in ${{ scope }}: ${{ title: issueCreate.title }}`,
          );
        }
        return resolve(msg`Confirm creating ${{ tracker }} issue: ${{ title: issueCreate.title }}`);
      }
      return item.summary.trim() || item.detail?.trim() || "";
    }
    case "watchdog_circuit_open": {
      const watchdog = item.watchdog;
      if (watchdog?.recoveryCount !== undefined && watchdog.maxRecoveryAttempts !== undefined) {
        const faultReason = formatWatchdogFaultKind(watchdog.faultKind, resolve);
        const detail = item.detail?.trim();
        const reason = faultReason ?? (detail !== undefined && detail.length > 0 ? detail : null);
        if (reason !== null) {
          return resolve(
            msg`Auto-retry paused after ${{ attempts: watchdog.recoveryCount }}/${{ max: watchdog.maxRecoveryAttempts }} failed recovery attempts: ${{ reason }}.`,
          );
        }
        return resolve(
          msg`Auto-retry paused after ${{ attempts: watchdog.recoveryCount }}/${{ max: watchdog.maxRecoveryAttempts }} failed recovery attempts.`,
        );
      }
      return resolve(msg`Auto-retry paused after repeated failures. Review and resume when ready.`);
    }
    case "watchdog_confirmation": {
      if (item.watchdog?.tier2Stagnant === true) {
        return resolve(msg`Inspection detected stalled progress. Confirm to resume.`);
      }
      const withheldReason = item.watchdog?.withheldReason?.trim();
      if (withheldReason !== undefined && withheldReason.length > 0) {
        return resolve(msg`Automatic resume was withheld: ${{ reason: withheldReason }}`);
      }
      return resolve(msg`Automatic recovery requires your confirmation before resuming.`);
    }
    case "lane_attention":
    case "milestone_ready":
    case "mention":
      return item.summary.trim() || item.detail?.trim() || "";
  }
}

/** `repo #118` for one delivery PR URL, falling back to `#118` or the raw input. */
export function formatDeliveryPullRequestShortRef(url: string): string {
  try {
    const path = new URL(url).pathname.split("/").filter(Boolean);
    const marker = path.findIndex(
      (part) => part === "pull" || part === "pulls" || part === "pr" || part === "merge_requests",
    );
    if (marker > 0 && path[marker + 1] !== undefined) {
      // GitLab puts a `-` segment before `merge_requests`; the repository is before it.
      const previous = path[marker - 1];
      const repository = previous === "-" ? path[marker - 2] : previous;
      if (repository !== undefined) return `${repository} #${path[marker + 1]}`;
    }
    const last = path[path.length - 1];
    if (last !== undefined && /^\d+$/u.test(last)) return `#${last}`;
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** Newest settled decision first, one receipt per item, capped so a long session stays bounded. */
export function upsertSettledReceipt<T extends { readonly itemId: string }>(
  receipts: readonly T[],
  next: T,
  max = 20,
): T[] {
  return [next, ...receipts.filter((receipt) => receipt.itemId !== next.itemId)].slice(0, max);
}

/** Hide a receipt while its item is still pending, so both never show at once. */
export function visibleSettledReceipts<T extends { readonly itemId: string }>(
  receipts: readonly T[],
  activeItemIds: ReadonlySet<string>,
): readonly T[] {
  return receipts.filter((receipt) => !activeItemIds.has(receipt.itemId));
}

/** The queue dock is drawn when it has a decision, lane, or handled receipt to surface. */
export function hasQueueDockContent(counts: {
  readonly items: number;
  readonly lanes: number;
  readonly receipts?: number | undefined;
}): boolean {
  return counts.items > 0 || counts.lanes > 0 || (counts.receipts ?? 0) > 0;
}

export const BOT_SUPERVISION_LANE_ERROR_LABEL: string | Msg = msg`Supervision error`;

/** A failed supervision lane is surfaced as an error tag without marking the target failed. */
export function hasBotSupervisionLaneError(
  lane: Pick<BotSupervisionLaneSummary, "laneStatus" | "targetStatus">,
): boolean {
  return lane.targetStatus !== undefined && lane.laneStatus === "failed";
}

export type BotSupervisionLaneState = "failed" | "attention" | "running" | "idle";

type BotSupervisionLaneStateInput = Pick<
  BotSupervisionLaneSummary,
  "laneStatus" | "targetStatus" | "targetHasPendingApprovals" | "targetHasPendingUserInput"
>;

const ACTIVE_LANE_SHELL_STATUSES = new Set<OrchestrationV2ShellThreadStatus>([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** One derived state for every surface, tolerant of older servers without `targetStatus`. */
export function resolveBotSupervisionLaneState(
  lane: BotSupervisionLaneStateInput,
): BotSupervisionLaneState {
  if (lane.targetHasPendingApprovals === true || lane.targetHasPendingUserInput === true) {
    return "attention";
  }
  if (lane.targetStatus !== undefined) {
    if (lane.targetStatus === "failed") return "failed";
    if (
      ACTIVE_LANE_SHELL_STATUSES.has(lane.targetStatus) ||
      (lane.laneStatus !== null && ACTIVE_LANE_SHELL_STATUSES.has(lane.laneStatus))
    ) {
      return "running";
    }
    return "idle";
  }
  if (lane.laneStatus === "failed") return "failed";
  if (lane.laneStatus !== null && ACTIVE_LANE_SHELL_STATUSES.has(lane.laneStatus)) {
    return "running";
  }
  return "idle";
}

const LANE_STATE_RANK: Readonly<Record<BotSupervisionLaneState, number>> = {
  failed: 0,
  attention: 1,
  running: 2,
  idle: 3,
};

export function compareBotSupervisionLanes(
  left: BotSupervisionLaneStateInput,
  right: BotSupervisionLaneStateInput,
): number {
  const stateDelta =
    LANE_STATE_RANK[resolveBotSupervisionLaneState(left)] -
    LANE_STATE_RANK[resolveBotSupervisionLaneState(right)];
  if (stateDelta !== 0) return stateDelta;
  return Number(hasBotSupervisionLaneError(right)) - Number(hasBotSupervisionLaneError(left));
}

export type BotSupervisionLiveShell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "title"
  | "archivedAt"
  | "deletedAt"
  | "settledOverride"
  | "settledAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "source"
>;

function isSettledLiveShell(
  shell: Pick<BotSupervisionLiveShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    shell.settledOverride === "settled" ||
    (shell.settledOverride !== "active" && shell.settledAt !== null)
  );
}

/** Reconciles overview lanes with live thread shells so stale failure state and settled targets clear. */
export function reconcileBotSupervisionLanesWithShells(
  lanes: ReadonlyArray<BotSupervisionLaneSummary>,
  environmentId: EnvironmentId,
  shells: ReadonlyArray<BotSupervisionLiveShell>,
): ReadonlyArray<BotSupervisionLaneSummary> {
  if (lanes.length === 0 || shells.length === 0) return lanes;
  const byId = new Map<ThreadId, BotSupervisionLiveShell>();
  for (const shell of shells) {
    if (shell.environmentId === environmentId) byId.set(shell.id, shell);
  }
  if (byId.size === 0) return lanes;
  let changed = false;
  const next: Array<BotSupervisionLaneSummary> = [];
  for (const lane of lanes) {
    const targetShell = byId.get(lane.targetThreadId);
    if (
      targetShell !== undefined &&
      (targetShell.deletedAt !== null ||
        targetShell.archivedAt !== null ||
        isSettledLiveShell(targetShell))
    ) {
      changed = true;
      continue;
    }
    const laneShell = byId.get(lane.laneThreadId);
    if (targetShell === undefined && laneShell === undefined) {
      next.push(lane);
      continue;
    }
    const nextTargetTitle = targetShell === undefined ? lane.targetTitle : targetShell.title;
    const nextTargetStatus =
      targetShell === undefined
        ? lane.targetStatus
        : (targetShell.source.activityRunStatus ??
          (backgroundWorkHoldsCompletion(targetShell.source.pendingBackgroundTasks ?? []) &&
          targetShell.source.status !== "failed"
            ? "waiting"
            : targetShell.source.status));
    const nextTargetHasPendingApprovals =
      targetShell === undefined ? lane.targetHasPendingApprovals : targetShell.hasPendingApprovals;
    const nextTargetHasPendingUserInput =
      targetShell === undefined ? lane.targetHasPendingUserInput : targetShell.hasPendingUserInput;
    const nextLaneExists = laneShell === undefined ? lane.laneExists : laneShell.deletedAt === null;
    const nextLaneStatus =
      laneShell === undefined
        ? lane.laneStatus
        : nextLaneExists
          ? (laneShell.source.activityRunStatus ?? laneShell.source.status)
          : null;
    if (
      nextTargetTitle === lane.targetTitle &&
      nextTargetStatus === lane.targetStatus &&
      nextTargetHasPendingApprovals === lane.targetHasPendingApprovals &&
      nextTargetHasPendingUserInput === lane.targetHasPendingUserInput &&
      nextLaneExists === lane.laneExists &&
      nextLaneStatus === lane.laneStatus
    ) {
      next.push(lane);
      continue;
    }
    changed = true;
    next.push({
      ...lane,
      targetTitle: nextTargetTitle,
      ...(nextTargetStatus === undefined ? {} : { targetStatus: nextTargetStatus }),
      ...(nextTargetHasPendingApprovals === undefined
        ? {}
        : { targetHasPendingApprovals: nextTargetHasPendingApprovals }),
      ...(nextTargetHasPendingUserInput === undefined
        ? {}
        : { targetHasPendingUserInput: nextTargetHasPendingUserInput }),
      laneExists: nextLaneExists,
      laneStatus: nextLaneStatus,
    });
  }
  return changed ? next : lanes;
}

/** Inbox kinds whose title and lifecycle follow a supervised source thread shell. */
const SUPERVISION_INBOX_KINDS: ReadonlySet<BotRouterInboxItemKind> = new Set([
  "milestone_ready",
  "approval",
  "user_input",
  "watchdog_circuit_open",
  "watchdog_confirmation",
  "lane_attention",
  "mention",
]);

/**
 * Reconciles router inbox cards with live thread shells: supervised cards for settled, archived,
 * or deleted targets are dropped, and live renames replace their stale target title. Keeps the
 * original array reference when nothing changed.
 */
export function reconcileBotRouterInboxItemsWithShells(
  items: ReadonlyArray<BotRouterInboxItem>,
  environmentId: EnvironmentId,
  shells: ReadonlyArray<BotSupervisionLiveShell>,
  botThreadId: ThreadId | null,
): ReadonlyArray<BotRouterInboxItem> {
  if (items.length === 0 || shells.length === 0) return items;
  const byId = new Map<ThreadId, BotSupervisionLiveShell>();
  for (const shell of shells) {
    if (shell.environmentId === environmentId) byId.set(shell.id, shell);
  }
  if (byId.size === 0) return items;
  let changed = false;
  const next: Array<BotRouterInboxItem> = [];
  for (const item of items) {
    if (!SUPERVISION_INBOX_KINDS.has(item.kind) || item.targetThreadId === null) {
      next.push(item);
      continue;
    }
    const shell = byId.get(item.targetThreadId);
    if (shell === undefined) {
      next.push(item);
      continue;
    }
    const isBotSelfCard = botThreadId !== null && item.targetThreadId === botThreadId;
    if (
      !isBotSelfCard &&
      (shell.deletedAt !== null || shell.archivedAt !== null || isSettledLiveShell(shell))
    ) {
      changed = true;
      continue;
    }
    const liveTitle = shell.title.trim();
    if (liveTitle.length > 0 && liveTitle !== item.targetTitle) {
      changed = true;
      next.push({ ...item, targetTitle: liveTitle });
      continue;
    }
    next.push(item);
  }
  return changed ? next : items;
}

/** Reconciles a router overview against live shells, keeping its reference when nothing changed. */
export function reconcileBotRouterOverviewWithShells(
  overview: BotRouterOverviewSnapshot | null,
  environmentId: EnvironmentId,
  shells: ReadonlyArray<BotSupervisionLiveShell>,
): BotRouterOverviewSnapshot | null;
export function reconcileBotRouterOverviewWithShells(
  overview: BotRouterOverviewSnapshot | null | undefined,
  environmentId: EnvironmentId,
  shells: ReadonlyArray<BotSupervisionLiveShell>,
): BotRouterOverviewSnapshot | null | undefined;
export function reconcileBotRouterOverviewWithShells(
  overview: BotRouterOverviewSnapshot | null | undefined,
  environmentId: EnvironmentId,
  shells: ReadonlyArray<BotSupervisionLiveShell>,
): BotRouterOverviewSnapshot | null | undefined {
  if (overview == null || !Array.isArray(overview.lanes)) return overview;
  const lanes = reconcileBotSupervisionLanesWithShells(overview.lanes, environmentId, shells);
  const inboxItems = Array.isArray(overview.inboxItems)
    ? reconcileBotRouterInboxItemsWithShells(
        overview.inboxItems,
        environmentId,
        shells,
        overview.botThreadId,
      )
    : overview.inboxItems;
  return lanes === overview.lanes && inboxItems === overview.inboxItems
    ? overview
    : { ...overview, lanes, inboxItems };
}

export interface BotSupervisionLaneSummaryCounts {
  readonly total: number;
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly failedCount: number;
  readonly idleCount: number;
}

export function summarizeBotSupervisionLanes(
  lanes: ReadonlyArray<BotSupervisionLaneStateInput>,
): BotSupervisionLaneSummaryCounts {
  let runningCount = 0;
  let attentionCount = 0;
  let failedCount = 0;
  let idleCount = 0;
  for (const lane of lanes) {
    switch (resolveBotSupervisionLaneState(lane)) {
      case "failed":
        failedCount += 1;
        break;
      case "attention":
        attentionCount += 1;
        break;
      case "running":
        runningCount += 1;
        break;
      case "idle":
        idleCount += 1;
        break;
    }
  }
  return { total: lanes.length, runningCount, attentionCount, failedCount, idleCount };
}

export interface BotSupervisionLaneHeadline {
  readonly state: BotSupervisionLaneState;
  readonly count: number;
}

/**
 * The single headline state/count shared by the router pill and every queue dock. Priority is
 * `failed > attention > running > idle`, matching `compareBotSupervisionLanes`, so a failure or a
 * pending input is never masked by a green "running" label.
 */
export function resolveBotSupervisionLaneHeadline(
  summary: BotSupervisionLaneSummaryCounts,
): BotSupervisionLaneHeadline | null {
  if (summary.total === 0) return null;
  if (summary.failedCount > 0) return { state: "failed", count: summary.failedCount };
  if (summary.attentionCount > 0) return { state: "attention", count: summary.attentionCount };
  if (summary.runningCount > 0) return { state: "running", count: summary.runningCount };
  return { state: "idle", count: summary.total };
}

/** One headline label for all four lane states, so web and mobile never drift. */
export function formatBotSupervisionLaneHeadline(
  headline: BotSupervisionLaneHeadline,
  resolve: M = mSource,
): string {
  const { count } = headline;
  switch (headline.state) {
    case "running":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} task running`,
            other: part`${{ count }} tasks running`,
          },
        )}`,
      );
    case "failed":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} task failed`,
            other: part`${{ count }} tasks failed`,
          },
        )}`,
      );
    case "attention":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} task needs input`,
            other: part`${{ count }} tasks need input`,
          },
        )}`,
      );
    case "idle":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} supervised task`,
            other: part`${{ count }} supervised tasks`,
          },
        )}`,
      );
  }
}
