import type {
  ScheduledTaskSchedule,
  ScheduledTaskWebhookSignature,
} from "@t3tools/contracts/scheduledTask";

import { hopsOf, parseHopMarker } from "./loopGuard.ts";

type GitHubSchedule = Extract<ScheduledTaskSchedule, { type: "github" }>;

/** GitHub signs every delivery this way; the routine's secret is the webhook secret. */
export const GITHUB_SIGNATURE: ScheduledTaskWebhookSignature = {
  header: "x-hub-signature-256",
  encoding: "hex",
  prefix: "sha256=",
};

/** GitHub retries a delivery under the same id, so it is the replay key. */
const GITHUB_REPLAY_KEY = "{{headers.x-github-delivery}}";

export interface GitHubTriggerContext {
  readonly event: string;
  readonly action: string | undefined;
  readonly repo: string | undefined;
  readonly pr: number | undefined;
  readonly branch: string | undefined;
  readonly authorIsBot: boolean;
  readonly hops: number;
  /** The same change seen twice: suppressed within two minutes. */
  readonly fingerprint: string;
}

export type GitHubMatch =
  | { readonly _tag: "match"; readonly context: GitHubTriggerContext }
  | { readonly _tag: "filtered"; readonly reason: string };

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const positive = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
const firstPr = (value: unknown) =>
  Array.isArray(value) ? positive(record(value[0]).number) : undefined;

/** The branch each event is about: a PR's base, a check's or push's head. */
function branchOf(event: string, body: Record<string, unknown>): ReadonlyArray<string> {
  const pr = record(body.pull_request);
  switch (event) {
    case "pull_request":
    case "pull_request_review":
    case "pull_request_review_comment":
      return [text(record(pr.base).ref)].filter((ref) => ref !== undefined);
    case "check_run":
      return [text(record(record(body.check_run).check_suite).head_branch)].filter(
        (ref) => ref !== undefined,
      );
    case "check_suite":
      return [text(record(body.check_suite).head_branch)].filter((ref) => ref !== undefined);
    case "workflow_run":
      return [text(record(body.workflow_run).head_branch)].filter((ref) => ref !== undefined);
    case "status":
      return Array.isArray(body.branches)
        ? body.branches.flatMap((branch) => {
            const name = text(record(branch).name);
            return name === undefined ? [] : [name];
          })
        : [];
    case "push": {
      const ref = text(body.ref);
      return ref?.startsWith("refs/heads/") ? [ref.slice("refs/heads/".length)] : [];
    }
    default:
      return [];
  }
}

function prOf(event: string, body: Record<string, unknown>): number | undefined {
  switch (event) {
    case "pull_request":
    case "pull_request_review":
    case "pull_request_review_comment":
      return positive(record(body.pull_request).number);
    case "issue_comment": {
      const issue = record(body.issue);
      return issue.pull_request === undefined ? undefined : positive(issue.number);
    }
    case "check_run":
      return firstPr(record(body.check_run).pull_requests);
    case "check_suite":
      return firstPr(record(body.check_suite).pull_requests);
    case "workflow_run":
      return firstPr(record(body.workflow_run).pull_requests);
    default:
      return undefined;
  }
}

/** Text a person or bot wrote in this event, where a routine leaves its hop marker. */
function postedText(body: Record<string, unknown>): string | undefined {
  return text(record(body.comment).body) ?? text(record(body.review).body);
}

export function matchGitHubDelivery(
  schedule: GitHubSchedule,
  event: string | undefined,
  payload: unknown,
): GitHubMatch {
  if (event === undefined || !(schedule.events as ReadonlyArray<string>).includes(event))
    return { _tag: "filtered", reason: `event ${event ?? "(none)"} is not one of this routine's` };
  const body = record(payload);
  const action = text(body.action);
  if (schedule.actions?.length && (action === undefined || !schedule.actions.includes(action)))
    return {
      _tag: "filtered",
      reason: `action ${action ?? "(none)"} is not one of this routine's`,
    };
  const repo = text(record(body.repository).full_name);
  const repos = schedule.repos?.map((name) => name.toLowerCase());
  if (repos?.length && (repo === undefined || !repos.includes(repo.toLowerCase())))
    return {
      _tag: "filtered",
      reason: `repository ${repo ?? "(none)"} is not one of this routine's`,
    };
  const branches = branchOf(event, body);
  if (schedule.branches?.length && !branches.some((name) => schedule.branches!.includes(name)))
    return {
      _tag: "filtered",
      reason: `branch ${branches.join(", ") || "(none)"} is not one of this routine's`,
    };
  const sender = record(body.sender);
  const marked = (() => {
    const posted = postedText(body);
    return posted === undefined ? undefined : parseHopMarker(posted);
  })();
  const authorIsBot =
    marked !== undefined || sender.type === "Bot" || text(sender.login)?.endsWith("[bot]") === true;
  const pr = prOf(event, body);
  const sha =
    text(record(record(body.pull_request).head).sha) ??
    text(record(body.check_suite).head_sha) ??
    text(record(body.check_run).head_sha) ??
    text(record(body.workflow_run).head_sha) ??
    text(body.sha) ??
    text(body.after);
  return {
    _tag: "match",
    context: {
      event,
      action,
      repo,
      pr,
      branch: branches[0],
      authorIsBot,
      hops: hopsOf({ authorIsBot, ...(marked === undefined ? {} : { marked }) }),
      fingerprint: [
        event,
        action ?? "",
        repo ?? "",
        pr ?? "",
        sha ?? "",
        String(record(body.comment).id ?? record(body.review).id ?? ""),
      ].join("|"),
    },
  };
}

type WebhookSchedule = Extract<ScheduledTaskSchedule, { type: "webhook" }>;

/** How the webhook endpoint serves a schedule: a GitHub trigger is a preset webhook. */
export function webhookScheduleOf(schedule: ScheduledTaskSchedule): WebhookSchedule | null {
  if (schedule.type === "webhook") return schedule;
  if (schedule.type !== "github") return null;
  return {
    type: "webhook",
    signature: GITHUB_SIGNATURE,
    maxDeliveryAgeMinutes: schedule.maxDeliveryAgeMinutes ?? null,
    dedupe: { replayKey: GITHUB_REPLAY_KEY },
  };
}
