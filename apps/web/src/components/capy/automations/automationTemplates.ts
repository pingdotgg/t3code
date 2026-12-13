import { msg } from "gt-react";
import {
  BugIcon,
  CalendarClockIcon,
  FlaskConicalIcon,
  HashIcon,
  KanbanIcon,
  MessagesSquareIcon,
  NewspaperIcon,
  PackageIcon,
  WebhookIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import type { DraftState } from "../../settings/scheduledTasksSettings.logic";

export type AutomationTrigger = "schedule" | "webhook" | "slack" | "linear" | "sentry";

export interface AutomationTemplate {
  readonly id: string;
  readonly icon: LucideIcon;
  /** `msg()` strings, resolved with `useMessages()`. */
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
  readonly trigger: AutomationTrigger;
  /** Prefills T3's scheduled-task editor. Absent when T3 has no local trigger for it yet. */
  readonly draft?: Partial<DraftState>;
}

const EVERY_DAY = new Set([0, 1, 2, 3, 4, 5, 6]);
const WEEKDAYS = new Set([1, 2, 3, 4, 5]);

/** Capy's starting points. Each one T3 can run locally opens the scheduled-task editor prefilled. */
export const AUTOMATION_TEMPLATES: ReadonlyArray<AutomationTemplate> = [
  {
    id: "weekly-dependency-updates",
    icon: PackageIcon,
    title: msg("Weekly dependency updates"),
    description: msg("Prepare small, safe dependency updates on a weekly cadence"),
    prompt: msg(
      "Find outdated dependencies, update the ones with low risk in small batches, run the tests, and open a pull request that lists each change and its changelog.",
    ),
    trigger: "schedule",
    draft: { scheduleMode: "fixed", timeOfDay: "09:00", weekdays: new Set([1]) },
  },
  {
    id: "custom-webhook-triage",
    icon: WebhookIcon,
    title: msg("Custom webhook triage"),
    description: msg("Classify and triage arbitrary external events through a secure webhook"),
    prompt: msg(
      "Read the webhook payload, classify the event, decide whether it needs action, and summarize what you found with links to the affected code.",
    ),
    trigger: "webhook",
    draft: { scheduleMode: "webhook" },
  },
  {
    id: "daily-standup-summary",
    icon: NewspaperIcon,
    title: msg("Daily standup summary"),
    description: msg("Summarize yesterday's commits, pull requests and open threads each morning"),
    prompt: msg(
      "Summarize what changed in this repository since the last weekday: merged pull requests, notable commits, failing checks and anything blocked. Keep it short enough to read at standup.",
    ),
    trigger: "schedule",
    draft: { scheduleMode: "fixed", timeOfDay: "09:00", weekdays: WEEKDAYS },
  },
  {
    id: "nightly-test-run",
    icon: FlaskConicalIcon,
    title: msg("Nightly test run"),
    description: msg("Run the full test suite overnight and report new failures"),
    prompt: msg(
      "Run the full test suite. If anything fails, find the commit that broke it, explain the failure, and propose a fix. Report flaky tests separately.",
    ),
    trigger: "schedule",
    draft: { scheduleMode: "fixed", timeOfDay: "02:00", weekdays: EVERY_DAY },
  },
  {
    id: "pr-review-sweep",
    icon: PullRequestGlyph.pullRequest,
    title: msg("PR review sweep"),
    description: msg("Review open pull requests that are waiting on feedback"),
    prompt: msg(
      "List the open pull requests waiting for review, review each one for bugs and missing tests, and leave a concise summary of what needs attention.",
    ),
    trigger: "schedule",
    draft: { scheduleMode: "fixed", timeOfDay: "16:00", weekdays: WEEKDAYS },
  },
  {
    id: "issue-triage",
    icon: CalendarClockIcon,
    title: msg("Triage new issues"),
    description: msg("Label and summarize issues opened since yesterday"),
    prompt: msg(
      "Look at the issues opened since yesterday, label them, find duplicates, and summarize which ones need a person first.",
    ),
    trigger: "schedule",
    draft: { scheduleMode: "fixed", timeOfDay: "09:30", weekdays: WEEKDAYS },
  },
  {
    id: "slack-customer-bug-triage",
    icon: HashIcon,
    title: msg("Slack customer bug triage"),
    description: msg(
      "Detect customer bug reports in Slack, investigate impact, and prepare a verified fix path",
    ),
    prompt: "",
    trigger: "slack",
  },
  {
    id: "slack-support-question-triage",
    icon: MessagesSquareIcon,
    title: msg("Slack support question triage"),
    description: msg(
      "Classify technical Slack questions and draft answers grounded in repository context",
    ),
    prompt: "",
    trigger: "slack",
  },
  {
    id: "linear-issue-to-pr",
    icon: KanbanIcon,
    title: msg("Linear issue to PR"),
    description: msg("Turn implementation-ready Linear issues into scoped pull requests"),
    prompt: "",
    trigger: "linear",
  },
  {
    id: "sentry-issue-investigation",
    icon: BugIcon,
    title: msg("Sentry issue investigation"),
    description: msg("Investigate new or regressed Sentry issues and prepare verified fixes"),
    prompt: "",
    trigger: "sentry",
  },
];
