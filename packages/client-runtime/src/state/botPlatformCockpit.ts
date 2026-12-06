import {
  DEFAULT_BOT_PROTECTED_DOMAINS,
  type BotAutonomyLevel,
  type BotAutonomyPolicy,
  type BotDecision,
  type BotDecisionRisk,
  type BotId,
  type BotLoopRun,
  type BotProfile,
  type BotStateEntry,
  type BotStateUpdatedBy,
  type BotTrackedWorker,
} from "@t3tools/contracts";

const RISK_ORDER: Record<BotDecisionRisk, number> = { high: 0, medium: 1, low: 2 };

const timestampOf = (isoDateTime: string): number => {
  const milliseconds = Date.parse(isoDateTime);
  return Number.isFinite(milliseconds) ? milliseconds : 0;
};

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const decisionExpired = (decision: BotDecision, nowMs: number): boolean => {
  if (decision.expiresAt === null) return false;
  const expiresAtMs = Date.parse(decision.expiresAt);
  // An unreadable expiry keeps the card visible: hiding an approval request is the worse failure.
  return Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs;
};

const compareDecisions = (left: BotDecision, right: BotDecision): number => {
  const risk = RISK_ORDER[left.risk] - RISK_ORDER[right.risk];
  if (risk !== 0) return risk;
  const created = timestampOf(right.createdAt) - timestampOf(left.createdAt);
  return created !== 0 ? created : compareText(left.id, right.id);
};

/** The decisions a person still has to answer: pending, unexpired, riskiest and newest first. */
export function selectPendingBotDecisions<Decision extends BotDecision>(
  decisions: ReadonlyArray<Decision>,
  nowMs: number,
): ReadonlyArray<Decision> {
  return decisions
    .filter((decision) => decision.state === "pending" && !decisionExpired(decision, nowMs))
    .sort(compareDecisions);
}

const ACTION_CLASS_SEPARATOR = /[^a-z0-9]+/u;
const CAMEL_CASE_BOUNDARY = /(\p{Ll})(\p{Lu})/gu;

const actionClassSegments = (value: string): ReadonlyArray<string> =>
  value
    .replace(CAMEL_CASE_BOUNDARY, "$1 $2")
    .toLowerCase()
    .split(ACTION_CLASS_SEPARATOR)
    .filter((segment) => segment.length > 0);

const containsSegmentRun = (
  segments: ReadonlyArray<string>,
  run: ReadonlyArray<string>,
): boolean => {
  for (let start = 0; start + run.length <= segments.length; start += 1) {
    if (run.every((segment, offset) => segments[start + offset] === segment)) return true;
  }
  return false;
};

/**
 * Whether a decision's action class touches a protected domain such as `billing` or `auth`.
 * Domains match whole segments, so `billing.update`, `billingAddress` and `auth.credentials`
 * match while `authorBio` does not. Protected classes never offer "Approve & auto-allow".
 */
export function isActionClassProtected(
  actionClass: string,
  protectedDomains: ReadonlyArray<string> = DEFAULT_BOT_PROTECTED_DOMAINS,
): boolean {
  const segments = actionClassSegments(actionClass);
  if (segments.length === 0) return false;
  return protectedDomains.some((domain) => {
    const domainSegments = actionClassSegments(domain);
    return domainSegments.length > 0 && containsSegmentRun(segments, domainSegments);
  });
}

export interface BotInboxDecision<Bot extends BotProfile, Decision extends BotDecision> {
  readonly bot: Bot;
  readonly decision: Decision;
}

export interface BotInboxWorker<Bot extends BotProfile, Worker extends BotTrackedWorker> {
  readonly bot: Bot;
  readonly worker: Worker;
}

export interface BotInboxRun<Bot extends BotProfile, Run extends BotLoopRun> {
  readonly bot: Bot;
  readonly run: Run;
}

export interface BotCeoInboxView<
  Bot extends BotProfile,
  Decision extends BotDecision,
  Worker extends BotTrackedWorker,
  Run extends BotLoopRun,
> {
  readonly pendingDecisions: ReadonlyArray<BotInboxDecision<Bot, Decision>>;
  readonly blockedWorkers: ReadonlyArray<BotInboxWorker<Bot, Worker>>;
  readonly activeWorkers: ReadonlyArray<BotInboxWorker<Bot, Worker>>;
  readonly recentRuns: ReadonlyArray<BotInboxRun<Bot, Run>>;
  readonly needsAttentionCount: number;
}

export const RECENT_BOT_RUN_LIMIT = 10;

/**
 * One inbox across every live bot: what waits on a person, what workers are doing, and the last
 * few loop runs. Deleted bots and their rows drop out, and each row carries its bot's profile.
 */
export function buildBotCeoInboxView<
  Bot extends BotProfile,
  Decision extends BotDecision,
  Worker extends BotTrackedWorker,
  Run extends BotLoopRun,
>(input: {
  readonly bots: ReadonlyArray<Bot>;
  readonly decisions: ReadonlyArray<Decision>;
  readonly workers: ReadonlyArray<Worker>;
  readonly runs: ReadonlyArray<Run>;
  readonly nowMs: number;
}): BotCeoInboxView<Bot, Decision, Worker, Run> {
  const liveBots = new Map(
    input.bots.filter((bot) => bot.deletedAt === null).map((bot) => [bot.id, bot] as const),
  );
  const botOf = (botId: BotId) => liveBots.get(botId);
  const pendingDecisions = selectPendingBotDecisions(input.decisions, input.nowMs).flatMap(
    (decision) => {
      const bot = botOf(decision.botId);
      return bot === undefined ? [] : [{ bot, decision }];
    },
  );
  const workers = input.workers.flatMap((worker) => {
    const bot = botOf(worker.botId);
    return bot === undefined ? [] : [{ bot, worker }];
  });
  const blockedWorkers = workers.filter(({ worker }) => worker.state === "waiting_approval");
  const activeWorkers = workers.filter(({ worker }) => worker.state === "running");
  const recentRuns = input.runs
    .flatMap((run) => {
      const bot = botOf(run.botId);
      return bot === undefined ? [] : [{ bot, run }];
    })
    .sort((left, right) => timestampOf(right.run.startedAt) - timestampOf(left.run.startedAt))
    .slice(0, RECENT_BOT_RUN_LIMIT);
  return {
    pendingDecisions,
    blockedWorkers,
    activeWorkers,
    recentRuns,
    needsAttentionCount: pendingDecisions.length + blockedWorkers.length,
  };
}

export interface BotAutonomyPostureSummary {
  readonly level: BotAutonomyLevel;
  readonly autoCount: number;
  readonly protectedCount: number;
  readonly maxRunsPerDay: number;
  readonly requireVerificationBeforeShip: boolean;
}

export function summarizeBotAutonomyPosture(policy: BotAutonomyPolicy): BotAutonomyPostureSummary {
  return {
    level: policy.level,
    autoCount: policy.autoAllowedClasses.length,
    protectedCount: policy.protectedDomains.length,
    maxRunsPerDay: policy.maxRunsPerDay,
    requireVerificationBeforeShip: policy.requireVerificationBeforeShip,
  };
}

export interface BotStateEntryView<Entry extends BotStateEntry> {
  readonly entry: Entry;
  readonly key: string;
  readonly raw: string;
  readonly parsed: boolean;
  readonly value: unknown;
  readonly updatedBy: BotStateUpdatedBy;
  readonly updatedAt: string;
}

/** Parses each `valueJson`, falling back to the raw text so a malformed entry still renders. */
export function parseBotStateEntries<Entry extends BotStateEntry>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<BotStateEntryView<Entry>> {
  return entries.map((entry) => {
    const base = {
      entry,
      key: entry.key,
      raw: entry.valueJson,
      updatedBy: entry.updatedBy,
      updatedAt: entry.updatedAt,
    };
    try {
      return { ...base, parsed: true, value: JSON.parse(entry.valueJson) as unknown };
    } catch {
      return { ...base, parsed: false, value: entry.valueJson };
    }
  });
}

/** One line for a state value: primitives as-is, arrays and objects flattened into a summary. */
export function formatBotStateValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) return value.map(formatBotStateValue).join(", ");
  if (typeof value === "object") {
    const fields = Object.entries(value as Record<string, unknown>);
    return fields.map(([key, field]) => `${key}: ${formatBotStateValue(field)}`).join(" · ");
  }
  return String(value);
}
