import type {
  ProjectId,
  ThreadId,
  ThreadSupervisorAction,
  ThreadSupervisorClassification,
  ThreadSupervisorDecision,
} from "@t3tools/contracts";

export const STUCK_AFTER_MS = 45 * 60_000;
/** Agent-only runs since the user last wrote, with no file changes. */
export const NO_PROGRESS_RUN_LIMIT = 4;
/** Agent-only runs since the user last wrote, regardless of progress. */
export const RUNAWAY_RUN_LIMIT = 12;
/** Supervisor nudges since the user last wrote. */
export const MAX_NUDGES_SINCE_HUMAN = 3;

export type SupervisorThreadStatus =
  | "idle"
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

const LIVE_STATUSES: ReadonlySet<SupervisorThreadStatus> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

export interface SupervisorThreadFacts {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly status: SupervisorThreadStatus;
  readonly latestRunId: string | null;
  readonly isSubagent: boolean;
  /** False when the parent is archived, deleted or otherwise gone. */
  readonly parentPresent: boolean;
  readonly readOnly: boolean;
  readonly pendingRequestId: string | null;
  readonly hasActionablePlan: boolean;
  readonly snoozed: boolean;
  readonly usageLimited: boolean;
  /** Awaited background work, running subagents or a thread wait keep the thread busy. */
  readonly busyWithChildren: boolean;
  readonly lastMessage: { readonly role: string; readonly text: string } | null;
  /** Normalized effective directory: the worktree, or the project root when there is none. */
  readonly cwd: string;
  readonly updatedAtMs: number;
  readonly runsSinceHuman: number;
  readonly noProgressStreak: number;
}

export interface SupervisorLedgerState {
  readonly nudgedRunId: string | null;
  readonly nudgesSinceHuman: number;
  readonly alertFingerprint: string | null;
}

export const EMPTY_LEDGER_STATE: SupervisorLedgerState = {
  nudgedRunId: null,
  nudgesSinceHuman: 0,
  alertFingerprint: null,
};

export interface SupervisorPlannedDecision extends ThreadSupervisorDecision {
  readonly fingerprint: string;
  readonly latestRunId: string | null;
}

const ALERT_ACTIONS: ReadonlySet<ThreadSupervisorAction> = new Set([
  "ESCALATE",
  "THRASH_ALERT",
  "COLLISION_ALERT",
]);

export function isAlertAction(action: ThreadSupervisorAction): boolean {
  return ALERT_ACTIONS.has(action);
}

// Work only a person may authorize. Any hit in the closing text turns a stop into a human gate.
const HUMAN_GATE_PATTERNS: ReadonlyArray<RegExp> = [
  /\bdeploy(s|ed|ing|ment)?\b/i,
  /\b(to|in|into|on) prod(uction)?\b/i,
  /\bprodu[cç][aã]o\b/i,
  /\bmerg(e|ing)\b/i,
  /\brelease\b/i,
  /\bpublish|\bpublicar\b/i,
  /\bforce[- ]push\b/i,
  /\bpush (to|para) (main|master)\b/i,
  /\b(delete|deleting|drop|truncate|wipe|apagar|excluir|deletar|remover)\b/i,
  /\brm -rf\b/i,
  /\b(pay|payment|purchase|buy|billing|invoice|pagamento|pagar|comprar|cobran[cç]a)\b/i,
  /\b(send|sending|envi[aeo]\w*|mand[aeo]\w*)\b.{0,30}\b(e-?mail|message|mensagem|slack|tweet|post)\b/i,
  /\b(secret|credential|password|token|api key|senha|credencial)s?\b/i,
  /\bapprov(e|al)|\baprova[cç][aã]o\b|\baprovar\b/i,
  /\bmigrat(e|ion)\b.{0,30}\bprod/i,
];

// The agent asks whether to keep going on work it was already given.
const CONTINUE_QUESTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(shall|should) i (proceed|continue|go ahead|start|implement|apply|move on|keep going)\b/i,
  /\b(want|like) me to (proceed|continue|go ahead|start|implement|apply|move on|keep going|do (it|that|this)|fix (it|that|this|them))\b/i,
  /\b(ready|okay|ok) to (proceed|continue|go ahead)\b/i,
  /\b(proceed|continue|go ahead)\?/i,
  /\b(posso|devo|podemos) (seguir|prosseguir|continuar|come[cç]ar|implementar|aplicar|avan[cç]ar)\b/i,
  /\bquer que eu (siga|prossiga|continue|implemente|aplique|fa[cç]a|comece|avance|corrija)\b/i,
  /\b(sigo|prossigo|continuo|avan[cç]o)\?/i,
];

const TAIL_CHARS = 600;

function tailOf(text: string): string {
  return text.length <= TAIL_CHARS ? text : text.slice(text.length - TAIL_CHARS);
}

export function matchesHumanGate(text: string): boolean {
  const tail = tailOf(text);
  return HUMAN_GATE_PATTERNS.some((pattern) => pattern.test(tail));
}

export function asksToContinue(text: string): boolean {
  const tail = tailOf(text);
  if (!tail.includes("?")) return false;
  return CONTINUE_QUESTION_PATTERNS.some((pattern) => pattern.test(tail));
}

function lastAssistantText(facts: SupervisorThreadFacts): string | null {
  return facts.lastMessage?.role === "assistant" ? facts.lastMessage.text : null;
}

interface Verdict {
  readonly classification: ThreadSupervisorClassification;
  readonly action: ThreadSupervisorAction;
  readonly reason: string;
  readonly collidesWith: ReadonlyArray<ThreadId>;
}

const verdict = (
  classification: ThreadSupervisorClassification,
  action: ThreadSupervisorAction,
  reason: string,
  collidesWith: ReadonlyArray<ThreadId> = [],
): Verdict => ({ classification, action, reason, collidesWith });

function classifyOne(
  facts: SupervisorThreadFacts,
  ledger: SupervisorLedgerState,
  liveByCwd: ReadonlyMap<string, ReadonlyArray<ThreadId>>,
  nowMs: number,
): Verdict {
  const othersLiveHere = (liveByCwd.get(facts.cwd) ?? []).filter((id) => id !== facts.threadId);

  if (facts.pendingRequestId !== null) {
    return verdict("HUMAN_GATE", "ESCALATE", "A question or approval waits on an answer.");
  }

  if (LIVE_STATUSES.has(facts.status)) {
    if (facts.isSubagent && !facts.parentPresent) {
      return verdict(
        "STUCK_OR_ORPHANED",
        "ESCALATE",
        "Subagent still runs but its parent is gone.",
      );
    }
    const quietMs = nowMs - facts.updatedAtMs;
    if (facts.status !== "waiting" && !facts.busyWithChildren && quietMs > STUCK_AFTER_MS) {
      return verdict(
        "STUCK_OR_ORPHANED",
        "ESCALATE",
        `No activity for ${Math.round(quietMs / 60_000)} minutes while ${facts.status}.`,
      );
    }
    if (!facts.isSubagent && othersLiveHere.length > 0) {
      return verdict(
        "COLLISION",
        "COLLISION_ALERT",
        "Another live thread works in the same directory without its own worktree.",
        othersLiveHere,
      );
    }
    return verdict("ACTIVE", "NOOP", `Run is ${facts.status}.`);
  }

  // Subagents report to their parent; the supervisor never wakes them.
  if (facts.isSubagent) return verdict("IDLE_ADVISORY", "NOOP", "Subagent; its parent owns it.");
  if (facts.snoozed) return verdict("IDLE_ADVISORY", "NOOP", "Snoozed by the user.");

  if (facts.runsSinceHuman >= RUNAWAY_RUN_LIMIT) {
    return verdict(
      "THRASHING",
      "THRASH_ALERT",
      `${facts.runsSinceHuman} agent-only runs since the user last wrote.`,
    );
  }
  if (facts.noProgressStreak >= NO_PROGRESS_RUN_LIMIT) {
    return verdict(
      "THRASHING",
      "THRASH_ALERT",
      `${facts.noProgressStreak} runs in a row changed no files.`,
    );
  }

  const text = lastAssistantText(facts);
  if (text === null || facts.status !== "completed") {
    return verdict("IDLE_ADVISORY", "NOOP", `Run ended ${facts.status}; nothing to resume.`);
  }
  const continues = asksToContinue(text);
  if (matchesHumanGate(text)) {
    return continues || text.includes("?")
      ? verdict("HUMAN_GATE", "ESCALATE", "The agent stopped at a step a person must approve.")
      : verdict("IDLE_ADVISORY", "NOOP", "Finished; mentions gated work but asks nothing.");
  }
  if (!continues) return verdict("IDLE_ADVISORY", "NOOP", "Finished without asking to continue.");

  // A false stop from here on. Each veto mirrors a guard a user-driven send would hit.
  if (facts.readOnly) return verdict("FALSE_STOP", "NOOP", "Read-only thread.");
  if (facts.hasActionablePlan) {
    return verdict("HUMAN_GATE", "ESCALATE", "A proposed plan waits for the user.");
  }
  if (facts.usageLimited) return verdict("FALSE_STOP", "NOOP", "Provider usage limit applies.");
  if (facts.busyWithChildren) return verdict("FALSE_STOP", "NOOP", "Background work still runs.");
  if (ledger.nudgedRunId !== null && ledger.nudgedRunId === facts.latestRunId) {
    return verdict("FALSE_STOP", "NOOP", "Already nudged for this run.");
  }
  if (ledger.nudgesSinceHuman >= MAX_NUDGES_SINCE_HUMAN) {
    return verdict(
      "THRASHING",
      "THRASH_ALERT",
      `Nudged ${ledger.nudgesSinceHuman} times since the user last wrote.`,
    );
  }
  if (othersLiveHere.length > 0) {
    return verdict(
      "FALSE_STOP",
      "NOOP",
      "Waits: another live thread works in the same directory.",
      othersLiveHere,
    );
  }
  return verdict("FALSE_STOP", "NUDGE", "Stopped to ask permission for work it was given.");
}

function fingerprintOf(facts: SupervisorThreadFacts, v: Verdict): string {
  return [
    v.classification,
    v.action,
    facts.latestRunId ?? "",
    facts.pendingRequestId ?? "",
    [...v.collidesWith].toSorted().join(","),
  ].join("|");
}

/**
 * Plans one sweep. Pure: the same facts, ledger and clock always give the same decisions.
 * Two nudges never land in one directory in the same sweep; the longest-waiting thread goes first.
 */
export function planSweep(input: {
  readonly threads: ReadonlyArray<SupervisorThreadFacts>;
  readonly ledger: ReadonlyMap<ThreadId, SupervisorLedgerState>;
  readonly nowMs: number;
}): ReadonlyArray<SupervisorPlannedDecision> {
  const liveByCwd = new Map<string, Array<ThreadId>>();
  for (const facts of input.threads) {
    if (!LIVE_STATUSES.has(facts.status) || facts.isSubagent) continue;
    const ids = liveByCwd.get(facts.cwd) ?? [];
    ids.push(facts.threadId);
    liveByCwd.set(facts.cwd, ids);
  }

  const ordered = input.threads.toSorted(
    (a, b) => a.updatedAtMs - b.updatedAtMs || a.threadId.localeCompare(b.threadId),
  );
  const nudgedCwds = new Map<string, ThreadId>();
  const decisions = new Map<ThreadId, SupervisorPlannedDecision>();
  for (const facts of ordered) {
    const ledger = input.ledger.get(facts.threadId) ?? EMPTY_LEDGER_STATE;
    let v = classifyOne(facts, ledger, liveByCwd, input.nowMs);
    if (v.action === "NUDGE") {
      const first = nudgedCwds.get(facts.cwd);
      if (first === undefined) {
        nudgedCwds.set(facts.cwd, facts.threadId);
      } else {
        v = verdict("FALSE_STOP", "NOOP", "Waits: another thread is resumed in this directory.", [
          first,
        ]);
      }
    }
    const fingerprint = fingerprintOf(facts, v);
    decisions.set(facts.threadId, {
      threadId: facts.threadId,
      projectId: facts.projectId,
      title: facts.title,
      classification: v.classification,
      action: v.action,
      reason: v.reason,
      collidesWith: [...v.collidesWith],
      notify: isAlertAction(v.action) && ledger.alertFingerprint !== fingerprint,
      fingerprint,
      latestRunId: facts.latestRunId,
    });
  }
  return input.threads.flatMap((facts) => decisions.get(facts.threadId) ?? []);
}

export const SUPERVISOR_NUDGE_TEXT =
  "[mncode supervisor] You stopped to ask whether to continue. Continue with the next step you proposed if it is part of the task you were given. If it needs a person (deploy, merge, release, an external message, spending, secrets or a destructive command), stop and say so plainly instead.";
