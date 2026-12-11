import type { OrchestrationV2Notification, ThreadPullRequestKey } from "@t3tools/contracts";
import { mFallback, msg, type M, type Msg } from "gt-i18n";

/**
 * A turn something other than the user started, read back from the notification the server
 * wrote. The server's summary is model-facing text, so the timeline rewords it here from its
 * fixed shapes (`provider-core/server/notification.ts`, `server/orchestration-v2/pullRequestWatch.ts`)
 * and falls back to the summary itself when it does not match one.
 */
export type WakeTone = "success" | "failure" | "warning" | "neutral";

export type WakeFactKind =
  | "checks-failed"
  | "checks-passed"
  | "checks-finished"
  | "checks-awaiting-approval"
  | "remarks"
  | "no-checks"
  | "conflicting"
  | "needs-rebase"
  | "merge-queue-removed"
  | "merged"
  | "closed"
  | "stopped-watching"
  | "other";

export interface WakeFact {
  readonly kind: WakeFactKind;
  readonly tone: WakeTone;
  readonly label: string;
}

export interface WakePullRequest {
  readonly number: number;
  readonly key: ThreadPullRequestKey | null;
  readonly facts: ReadonlyArray<WakeFact>;
}

export interface Wake {
  readonly source: OrchestrationV2Notification["source"]["kind"];
  readonly tone: WakeTone;
  /** What happened, in a person's words. It is never cut. */
  readonly headline: string;
  /** What it happened to: a command's description, an agent's name. It is cut first. */
  readonly subject: string | null;
  readonly exitCode: number | null;
  /** Set when the wake is a watched pull request's update; the headline is then empty. */
  readonly pullRequests: ReadonlyArray<WakePullRequest>;
}

type Outcome = OrchestrationV2Notification["outcome"];

const OUTCOME_TONE: Record<Outcome, WakeTone> = {
  completed: "success",
  failed: "failure",
  cancelled: "neutral",
  updated: "neutral",
  unknown: "neutral",
};

const HEADLINES = {
  command: {
    completed: msg("Command finished"),
    failed: msg("Command failed"),
    cancelled: msg("Command stopped"),
    updated: msg("Command reported"),
  },
  subagent: {
    completed: msg("Subagent finished"),
    failed: msg("Subagent failed"),
    cancelled: msg("Subagent stopped"),
    updated: msg("Subagent reported"),
  },
  delegated_task: {
    completed: msg("Delegated task finished"),
    failed: msg("Delegated task failed"),
    cancelled: msg("Delegated task stopped"),
    updated: msg("Delegated task has a question"),
  },
  monitor: {
    completed: msg("Monitor finished"),
    failed: msg("Monitor failed"),
    cancelled: msg("Monitor stopped"),
    updated: msg("Monitor reported"),
  },
  background_task: {
    completed: msg("Background task finished"),
    failed: msg("Background task failed"),
    cancelled: msg("Background task stopped"),
    updated: msg("Background task reported"),
  },
} as const satisfies Record<
  Exclude<OrchestrationV2Notification["source"]["kind"], "system">,
  Record<Exclude<Outcome, "unknown">, string | Msg>
>;

const FACTS: Record<string, { kind: WakeFactKind; tone: WakeTone; label: string | Msg }> = {
  "checks failed": { kind: "checks-failed", tone: "failure", label: msg("Checks failed") },
  "checks passed": { kind: "checks-passed", tone: "success", label: msg("Checks passed") },
  "checks finished": {
    kind: "checks-finished",
    tone: "failure",
    label: msg("Checks still failing"),
  },
  "checks await approval": {
    kind: "checks-awaiting-approval",
    tone: "warning",
    label: msg("Checks need approval"),
  },
  "new comments": { kind: "remarks", tone: "neutral", label: msg("New comments") },
  "no checks reported": { kind: "no-checks", tone: "neutral", label: msg("No checks reported") },
  "merge conflict": { kind: "conflicting", tone: "failure", label: msg("Merge conflict") },
  "rebase required": { kind: "needs-rebase", tone: "warning", label: msg("Rebase required") },
  "removed from merge queue": {
    kind: "merge-queue-removed",
    tone: "failure",
    label: msg("Removed from merge queue"),
  },
  merged: {
    kind: "merged",
    tone: "success",
    label: msg({ context: "pull request state" })`Merged`,
  },
  closed: {
    kind: "closed",
    tone: "neutral",
    label: msg({ context: "pull request state" })`Closed`,
  },
  "stopped watching": {
    kind: "stopped-watching",
    tone: "neutral",
    label: msg("Stopped watching"),
  },
};

const BACKGROUND_WORK =
  /^(Command|Subagent|Monitor|Background task)(?: "(.*)")? (?:finished|failed|was stopped|updated|reported new output)(?: \(exit (-?\d+)\))?$/su;
const DELEGATED_TASK = /^Delegated task(?: "(.*)")? (?:finished|failed|stopped|has a question)$/su;
const PULL_REQUEST_SECTION = /^#(\d+): (.+)$/su;

function capitalized(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The full label the summary cut at 80 characters, when the notification's detail carries it. */
function fullLabel(label: string, detail: string | undefined) {
  if (!label.endsWith("…") || detail === undefined) return label;
  const first = detail.trim().split("\n")[0]?.trim() ?? "";
  return first.startsWith(label.slice(0, -1)) ? first : label;
}

function pullRequestSections(
  notification: OrchestrationV2Notification,
  resolve: M,
): ReadonlyArray<WakePullRequest> | null {
  const source = notification.source;
  if (source.kind !== "monitor") return null;
  const stamps = [
    ...(source.pullRequest ? [source.pullRequest] : []),
    ...(source.otherPullRequests ?? []),
  ];
  const sections = notification.summary.split("; ").map((part) => PULL_REQUEST_SECTION.exec(part));
  if (sections.some((section) => section === null)) return null;
  return sections.map((section) => {
    const number = Number(section![1]);
    const stamp = stamps.find((candidate) => candidate.number === number);
    return {
      number,
      key:
        stamp === undefined
          ? null
          : { host: stamp.host, repository: stamp.repository, number: stamp.number },
      facts: section![2]!.split(", ").map((text) => {
        const fact = FACTS[text];
        return fact
          ? { kind: fact.kind, tone: fact.tone, label: resolve(fact.label) }
          : { kind: "other" as const, tone: "neutral" as const, label: capitalized(text) };
      }),
    };
  });
}

export function describeWake(
  notification: OrchestrationV2Notification,
  resolve: M = mFallback,
): Wake {
  const { source, outcome, summary, detail } = notification;
  const tone = OUTCOME_TONE[outcome];
  const base = { source: source.kind, tone, exitCode: null, pullRequests: [] };
  const pullRequests = pullRequestSections(notification, resolve);
  if (pullRequests !== null) return { ...base, headline: "", subject: null, pullRequests };
  if (source.kind === "system") return { ...base, headline: summary, subject: null };
  const verb = outcome === "unknown" ? "completed" : outcome;
  if (source.kind === "delegated_task") {
    const match = DELEGATED_TASK.exec(summary);
    if (match === null) return { ...base, headline: summary, subject: null };
    return {
      ...base,
      tone: outcome === "updated" ? "warning" : tone,
      headline: resolve(HEADLINES.delegated_task[verb]),
      subject: match[1] === undefined ? null : fullLabel(match[1], detail),
    };
  }
  const match = BACKGROUND_WORK.exec(summary);
  // Several reports in one wake keep the server's count ("2 commands finished").
  if (match === null) return { ...base, headline: summary, subject: null };
  return {
    ...base,
    headline: resolve(HEADLINES[source.kind][verb]),
    subject: match[2] === undefined ? null : fullLabel(match[2], detail),
    exitCode: match[3] === undefined ? null : Number(match[3]),
  };
}

/** The wake on one line, for clients that draw it as text. */
export function wakeText(wake: Wake): string {
  if (wake.pullRequests.length > 0) {
    return wake.pullRequests
      .map(({ number, facts }) => [`#${number}`, ...facts.map((fact) => fact.label)].join(" · "))
      .join("; ");
  }
  return [wake.headline, wake.subject].filter(Boolean).join(" · ");
}

/**
 * The part of the server's wake message a person reads when the row is opened: a pull request's
 * list of checks and comments, or a background command and the end of its output. Null when the
 * message has nothing beyond the summary.
 */
export function wakeMessageBody(wake: Wake, text: string | null | undefined): string | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  if (wake.pullRequests.length > 0) {
    // The update lists one change per "- " line, with indented items under it.
    const lines = trimmed.split("\n").filter((line) => /^ {0,2}- /u.test(line));
    return lines.length > 0 ? lines.join("\n") : null;
  }
  if (wake.source === "command" && /\nOutput tail:\n/u.test(trimmed)) return trimmed;
  return null;
}
