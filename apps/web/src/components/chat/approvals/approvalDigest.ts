/**
 * Pure data-plane logic for the approval digest. It never decides what authority an agent has:
 * the only decision a batch can produce is a one-shot `accept` per request, and only a human
 * actor may produce one. Push-hook checks are always excluded.
 */

export type ApprovalRiskLevel = "low" | "review" | "high";
export type ApprovalActorRole = "human" | "agent";

export type DigestRequestKind =
  | "command"
  | "file-read"
  | "file-change"
  | "mcp-elicitation"
  | "permission";

export type ApprovalDigestKind = DigestRequestKind | "push-hooks";

export interface DigestApprovalOption {
  readonly decision: string;
  readonly label: string;
  readonly warning?: string;
}

/** Structural shape satisfied by `ThreadPendingApproval`; kept narrow so this module stays pure. */
export interface DigestApproval {
  readonly requestId: string;
  readonly requestKind: DigestRequestKind;
  readonly detail?: string;
  readonly reason?: string;
  readonly pushHooks?: unknown;
  readonly options?: ReadonlyArray<DigestApprovalOption>;
  readonly responseCapability: "live" | "not_resumable";
}

export interface ApprovalDigestEntry {
  readonly approval: DigestApproval;
  /** Null means "not attributed to a turn"; it matches a null `currentTurnId`. */
  readonly turnId: string | null;
}

export interface ApprovalDigestInput {
  readonly entries: ReadonlyArray<ApprovalDigestEntry>;
  readonly currentTurnId: string | null;
  /** Fail closed: an unspecified actor cannot approve anything. */
  readonly actorRole?: ApprovalActorRole;
}

export interface RiskAssessment {
  readonly level: ApprovalRiskLevel;
  readonly signals: ReadonlyArray<string>;
}

export interface ApprovalDigestItem {
  readonly entry: ApprovalDigestEntry;
  readonly risk: RiskAssessment;
  readonly batchEligible: boolean;
  readonly exclusionReason?: string;
}

export interface ApprovalGroup {
  readonly key: ApprovalDigestKind;
  readonly items: ReadonlyArray<ApprovalDigestItem>;
  readonly maxRisk: ApprovalRiskLevel;
}

export interface ApprovalDigest {
  readonly currentTurnGroups: ReadonlyArray<ApprovalGroup>;
  readonly otherTurnCount: number;
  readonly approvalsThisTurn: number;
  readonly approvalsTotal: number;
  readonly batchEligibleCount: number;
}

export interface BatchExclusion {
  readonly requestId: string;
  readonly reason: string;
}

export interface SafeEditBatchPlan {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly eligibleRequestIds: ReadonlyArray<string>;
  readonly exclusions: ReadonlyArray<BatchExclusion>;
}

/** The only decision the batch sends. Never `acceptForSession` or `acceptAlways`. */
export const SAFE_EDIT_BATCH_DECISION = "accept" as const;

export const SAFE_EDIT_AGENT_DENIAL = "Only the person driving the thread can approve requests.";

const RISK_RANK: Readonly<Record<ApprovalRiskLevel, number>> = { high: 3, review: 2, low: 1 };

const SENSITIVE_DETAIL =
  /(\.env\b|secret|credential|private[_-]?key|password|passwd|\bauth\b|\bcrypto\b|id_rsa|\.pem\b|generated|lockfile|\.lock\b)/i;
const DESTRUCTIVE_DETAIL = /(rm\s+-rf|sudo\b|chmod\s+777|\.git\b|force\s+push|--force)/i;

/** Local, explainable cues only — no score, no model call, and no hidden confidence number. */
export function classifyApprovalRisk(approval: DigestApproval): RiskAssessment {
  if (approval.pushHooks) {
    return { level: "high", signals: ["Runs repository push hooks"] };
  }
  if (approval.requestKind === "command") {
    return { level: "high", signals: ["Runs a shell command"] };
  }
  if (approval.requestKind === "permission" || approval.requestKind === "mcp-elicitation") {
    return { level: "review", signals: ["Grants app or tool access"] };
  }
  if (approval.requestKind === "file-read") {
    return { level: "low", signals: ["Reads a file"] };
  }
  const detail = approval.detail ?? "";
  if (DESTRUCTIVE_DETAIL.test(detail)) {
    return { level: "high", signals: ["Touches destructive or version-control paths"] };
  }
  if (SENSITIVE_DETAIL.test(detail)) {
    return { level: "review", signals: ["Touches auth, secret, or generated files"] };
  }
  return { level: "low", signals: ["Edits a file"] };
}

/** One predicate shared by the card and the batch plan so the two cannot drift apart. */
export function safeEditExclusion(
  entry: ApprovalDigestEntry,
  currentTurnId: string | null,
): string | null {
  const approval = entry.approval;
  if (entry.turnId !== currentTurnId) return "Belongs to a different turn";
  if (approval.pushHooks) return "Push hook prompts are never batch-approved";
  if (approval.requestKind !== "file-change") return "Only file edits are eligible";
  if (approval.responseCapability !== "live") return "Request is no longer resumable";
  if (approval.options?.some((option) => option.warning)) return "Request carries a warning";
  if (classifyApprovalRisk(approval).level !== "low") return "Flagged for review";
  return null;
}

function groupKey(approval: DigestApproval): ApprovalDigestKind {
  return approval.pushHooks ? "push-hooks" : approval.requestKind;
}

function higherRisk(a: ApprovalRiskLevel, b: ApprovalRiskLevel): ApprovalRiskLevel {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

const NOUNS: Readonly<Record<ApprovalDigestKind, readonly [string, string]>> = {
  "file-change": ["file write", "file writes"],
  "file-read": ["file read", "file reads"],
  command: ["command", "commands"],
  permission: ["permission request", "permission requests"],
  "mcp-elicitation": ["app access request", "app access requests"],
  "push-hooks": ["push hook check", "push hook checks"],
};

const PATH_TOKEN = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g;

function commonDirectory(details: ReadonlyArray<string>): string | null {
  const directories: ReadonlyArray<string>[] = [];
  for (const detail of details) {
    for (const match of detail.match(PATH_TOKEN) ?? []) {
      const segments = match.split("/");
      segments.pop();
      if (segments.length > 0) directories.push(segments);
    }
  }
  const [first, ...rest] = directories;
  if (!first) return null;
  let prefix = first;
  for (const dir of rest) {
    let length = 0;
    while (length < prefix.length && length < dir.length && prefix[length] === dir[length]) {
      length += 1;
    }
    prefix = prefix.slice(0, length);
    if (prefix.length === 0) return null;
  }
  return `${prefix.join("/")}/`;
}

/** "3 file writes in src/", "1 command" — a count and a place, never a score. */
export function describeGroup(group: ApprovalGroup): string {
  const count = group.items.length;
  const nouns = NOUNS[group.key];
  const noun = count === 1 ? nouns[0] : nouns[1];
  const directory = commonDirectory(
    group.items.map((item) => item.entry.approval.detail ?? ""),
  );
  return directory ? `${count} ${noun} in ${directory}` : `${count} ${noun}`;
}

export function buildApprovalDigest(input: ApprovalDigestInput): ApprovalDigest {
  const actorIsHuman = (input.actorRole ?? "agent") === "human";
  const currentEntries: ApprovalDigestEntry[] = [];
  let otherTurnCount = 0;
  for (const entry of input.entries) {
    if (entry.turnId === input.currentTurnId) currentEntries.push(entry);
    else otherTurnCount += 1;
  }

  const buckets = new Map<ApprovalDigestKind, ApprovalDigestItem[]>();
  for (const entry of currentEntries) {
    const exclusion = safeEditExclusion(entry, input.currentTurnId);
    const item: ApprovalDigestItem = {
      entry,
      risk: classifyApprovalRisk(entry.approval),
      batchEligible: actorIsHuman && exclusion === null,
      ...(exclusion === null ? {} : { exclusionReason: exclusion }),
    };
    const key = groupKey(entry.approval);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }

  const groups: ApprovalGroup[] = [];
  for (const [key, items] of buckets) {
    items.sort(
      (a, b) =>
        RISK_RANK[b.risk.level] - RISK_RANK[a.risk.level] ||
        (a.entry.approval.detail ?? "").localeCompare(b.entry.approval.detail ?? ""),
    );
    let maxRisk: ApprovalRiskLevel = items[0]?.risk.level ?? "low";
    for (const item of items) maxRisk = higherRisk(maxRisk, item.risk.level);
    groups.push({ key, items, maxRisk });
  }
  groups.sort(
    (a, b) =>
      RISK_RANK[b.maxRisk] - RISK_RANK[a.maxRisk] || a.key.localeCompare(b.key),
  );

  return {
    currentTurnGroups: groups,
    otherTurnCount,
    approvalsThisTurn: currentEntries.length,
    approvalsTotal: input.entries.length,
    batchEligibleCount: groups.reduce(
      (total, group) => total + group.items.filter((item) => item.batchEligible).length,
      0,
    ),
  };
}

export function planTurnSafeEditApprovals(input: ApprovalDigestInput): SafeEditBatchPlan {
  if ((input.actorRole ?? "agent") !== "human") {
    return {
      allowed: false,
      reason: SAFE_EDIT_AGENT_DENIAL,
      eligibleRequestIds: [],
      exclusions: [],
    };
  }
  const eligibleRequestIds: string[] = [];
  const exclusions: BatchExclusion[] = [];
  for (const entry of input.entries) {
    const exclusion = safeEditExclusion(entry, input.currentTurnId);
    if (exclusion === null) eligibleRequestIds.push(entry.approval.requestId);
    else exclusions.push({ requestId: entry.approval.requestId, reason: exclusion });
  }
  return { allowed: true, eligibleRequestIds, exclusions };
}
