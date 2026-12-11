import type { OrchestrationV2Notification, ThreadPullRequestKey } from "@t3tools/contracts";
import { mFallback, msg, part, plural, type M, type Msg } from "gt-i18n";

/**
 * A turn something other than the user started, read back from the notification the server
 * wrote. The server's summary is model-facing text, so the timeline rewords it here from its
 * fixed shapes (`provider-core/server/notification.ts`, `server/orchestration-v2/pullRequestWatch.ts`)
 * and falls back to the summary itself when it does not match one.
 */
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
  /** A lower-case phrase that reads after the pull request's number ("checks failed"). */
  readonly label: string;
  readonly failed: boolean;
}

export interface WakePullRequest {
  readonly number: number;
  readonly key: ThreadPullRequestKey | null;
  readonly facts: ReadonlyArray<WakeFact>;
}

export interface Wake {
  readonly source: OrchestrationV2Notification["source"]["kind"];
  /** What happened, in a person's words. */
  readonly headline: string;
  /** What it happened to: a command's description, an agent's name. */
  readonly subject: string | null;
  readonly exitCode: number | null;
  /** Set when the wake is a watched pull request's update; the headline is then empty. */
  readonly pullRequests: ReadonlyArray<WakePullRequest>;
}

type Outcome = OrchestrationV2Notification["outcome"];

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

const FACTS: Record<string, { kind: WakeFactKind; failed?: true; label: string | Msg }> = {
  "checks failed": {
    kind: "checks-failed",
    failed: true,
    label: msg({ context: "pull request update" })`checks failed`,
  },
  "checks passed": {
    kind: "checks-passed",
    label: msg({ context: "pull request update" })`checks passed`,
  },
  "checks finished": {
    kind: "checks-finished",
    failed: true,
    label: msg({ context: "pull request update" })`checks still failing`,
  },
  "checks await approval": {
    kind: "checks-awaiting-approval",
    label: msg({ context: "pull request update" })`checks need approval`,
  },
  "new comments": {
    kind: "remarks",
    label: msg({ context: "pull request update" })`new comments`,
  },
  "no checks reported": {
    kind: "no-checks",
    label: msg({ context: "pull request update" })`no checks reported`,
  },
  "merge conflict": {
    kind: "conflicting",
    failed: true,
    label: msg({ context: "pull request update" })`merge conflict`,
  },
  "rebase required": {
    kind: "needs-rebase",
    label: msg({ context: "pull request update" })`rebase required`,
  },
  "removed from merge queue": {
    kind: "merge-queue-removed",
    failed: true,
    label: msg({ context: "pull request update" })`removed from merge queue`,
  },
  merged: { kind: "merged", label: msg({ context: "pull request update" })`merged` },
  closed: { kind: "closed", label: msg({ context: "pull request update" })`closed` },
  "stopped watching": {
    kind: "stopped-watching",
    label: msg({ context: "pull request update" })`stopped watching`,
  },
};

// Several pull requests in one wake read as a count per fact, in this order.
const FACT_COUNTS: ReadonlyArray<{
  kinds: ReadonlyArray<WakeFactKind>;
  label: (count: number) => string | Msg;
}> = [
  {
    kinds: ["checks-failed", "checks-finished"],
    label: (count) =>
      msg`${plural({ count }, { one: part`${{ count }} failed`, other: part`${{ count }} failed` })}`,
  },
  {
    kinds: ["conflicting"],
    label: (count) =>
      msg`${plural(
        { count },
        { one: part`${{ count }} with conflicts`, other: part`${{ count }} with conflicts` },
      )}`,
  },
  {
    kinds: ["merge-queue-removed"],
    label: (count) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} out of the merge queue`,
          other: part`${{ count }} out of the merge queue`,
        },
      )}`,
  },
  {
    kinds: ["needs-rebase"],
    label: (count) =>
      msg`${plural(
        { count },
        { one: part`${{ count }} needs a rebase`, other: part`${{ count }} need a rebase` },
      )}`,
  },
  {
    kinds: ["checks-awaiting-approval"],
    label: (count) =>
      msg`${plural(
        { count },
        { one: part`${{ count }} needs approval`, other: part`${{ count }} need approval` },
      )}`,
  },
  {
    kinds: ["remarks"],
    label: (count) =>
      msg`${plural(
        { count },
        { one: part`${{ count }} with new comments`, other: part`${{ count }} with new comments` },
      )}`,
  },
  {
    kinds: ["checks-passed"],
    label: (count) =>
      msg`${plural({ count }, { one: part`${{ count }} passed`, other: part`${{ count }} passed` })}`,
  },
  {
    kinds: ["no-checks"],
    label: (count) =>
      msg`${plural(
        { count },
        { one: part`${{ count }} without checks`, other: part`${{ count }} without checks` },
      )}`,
  },
  {
    kinds: ["merged"],
    label: (count) =>
      msg`${plural({ count }, { one: part`${{ count }} merged`, other: part`${{ count }} merged` })}`,
  },
  {
    kinds: ["closed"],
    label: (count) =>
      msg`${plural({ count }, { one: part`${{ count }} closed`, other: part`${{ count }} closed` })}`,
  },
];

const BACKGROUND_WORK =
  /^(Command|Subagent|Monitor|Background task)(?: "(.*)")? (?:finished|failed|was stopped|updated|reported new output)(?: \(exit (-?\d+)\))?$/su;
const DELEGATED_TASK = /^Delegated task(?: "(.*)")? (?:finished|failed|stopped|has a question)$/su;
const PULL_REQUEST_SECTION = /^#(\d+): (.+)$/su;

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
          ? { kind: fact.kind, label: resolve(fact.label), failed: fact.failed === true }
          : { kind: "other" as const, label: text, failed: false };
      }),
    };
  });
}

export function describeWake(
  notification: OrchestrationV2Notification,
  resolve: M = mFallback,
): Wake {
  const { source, outcome, summary, detail } = notification;
  const base = { source: source.kind, exitCode: null, pullRequests: [] };
  const pullRequests = pullRequestSections(notification, resolve);
  if (pullRequests !== null) return { ...base, headline: "", subject: null, pullRequests };
  if (source.kind === "system") return { ...base, headline: summary, subject: null };
  const verb = outcome === "unknown" ? "completed" : outcome;
  if (source.kind === "delegated_task") {
    const match = DELEGATED_TASK.exec(summary);
    if (match === null) return { ...base, headline: summary, subject: null };
    return {
      ...base,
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

/** One pull request's facts in words, or that it merged or closed. */
export function wakePullRequestText(pullRequest: WakePullRequest, resolve: M = mFallback): string {
  const { number, facts } = pullRequest;
  const ended = facts.find((fact) => fact.kind === "merged" || fact.kind === "closed");
  if (ended?.kind === "merged") return resolve(msg`#${{ number }} merged`);
  if (ended?.kind === "closed") return resolve(msg`#${{ number }} closed`);
  return `#${number}: ${facts.map((fact) => fact.label).join(", ")}`;
}

/** The wake as one line of plain text, outcome first. Every client draws this same line. */
export function wakeText(wake: Wake, resolve: M = mFallback): string {
  const { pullRequests } = wake;
  if (pullRequests.length === 1) return wakePullRequestText(pullRequests[0]!, resolve);
  if (pullRequests.length > 1) {
    const total = pullRequests.length;
    const head = resolve(
      msg`${plural(
        { count: total },
        {
          one: part`${{ count: total }} pull request`,
          other: part`${{ count: total }} pull requests`,
        },
      )}`,
    );
    const counts = FACT_COUNTS.flatMap(({ kinds, label }) => {
      const count = pullRequests.filter(({ facts }) =>
        facts.some((fact) => kinds.includes(fact.kind)),
      ).length;
      return count > 0 ? [resolve(label(count))] : [];
    });
    return counts.length > 0 ? `${head}: ${counts.join(", ")}` : head;
  }
  const { exitCode } = wake;
  const headline =
    exitCode !== null && exitCode !== 0
      ? `${wake.headline} (${resolve(msg`exit ${{ code: exitCode }}`)})`
      : wake.headline;
  return wake.subject ? `${headline}: ${wake.subject}` : headline;
}

/**
 * What a person reads under one pull request when the row is opened: its list of checks and
 * comments from the server's update. Null when the message has none for it.
 */
export function wakePullRequestDetail(
  text: string | null | undefined,
  number: number,
): string | null {
  // Each pull request's update starts with this line; a wake with several joins them.
  const sections = (text ?? "").split(/^(?=Update on pull request #\d+ )/mu);
  const section = sections.find((part) => part.startsWith(`Update on pull request #${number} `));
  // The update lists one change per "- " line, with indented items under it.
  const lines = section?.split("\n").filter((line) => /^ {0,2}- /u.test(line)) ?? [];
  return lines.length > 0 ? lines.join("\n") : null;
}

/** A background command and the end of its output, when the server's message carries it. */
export function wakeMessageBody(wake: Wake, text: string | null | undefined): string | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  if (wake.source === "command" && /\nOutput tail:\n/u.test(trimmed)) return trimmed;
  return null;
}
