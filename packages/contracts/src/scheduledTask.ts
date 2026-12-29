import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  CommandId,
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId } from "./bots.ts";
import { BotSkillName } from "./botSkills.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadReference,
} from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const TimeOfDay = TrimmedNonEmptyString.check(
  Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/),
).annotate({ description: "Local time as HH:MM, such as 09:30." });

export const MIN_SCHEDULED_TASK_INTERVAL_MS = 60_000;

/** Older tasks can store intervals shorter than the scheduler allows. */
export function scheduledTaskEffectiveIntervalMs(everyMs: number): number {
  return Math.max(everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS);
}

const ScheduledTaskIntervalMs = Schema.Int.check(Schema.isGreaterThan(0));

const ScheduledTaskIntervalSchedule = Schema.Struct({
  type: Schema.Literal("interval"),
  everyMs: ScheduledTaskIntervalMs,
});

const ScheduledTaskFixedTimeSchedule = Schema.Struct({
  type: Schema.Literal("fixed_time"),
  timeOfDay: TimeOfDay,
  weekdays: Schema.optional(
    Schema.Array(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })).annotate({
        description: "0 is Sunday.",
      }),
    ).annotate({
      description: "Default: every day.",
    }),
  ),
});

const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const YEAR_0000 = Date.parse("0000-01-01T00:00:00Z");
const YEAR_10000 = Date.parse("+010000-01-01T00:00:00Z");

/** Date.parse rolls impossible days like Feb 30 into the next month, so check the day too. */
function isIsoWithOffset(value: string): boolean {
  const match = ISO_WITH_OFFSET.exec(value);
  // The server stores UTC, which must stay a four-digit year to decode again.
  const time = Date.parse(value);
  if (!match || !(time >= YEAR_0000 && time < YEAR_10000)) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

// Checked by filter, not pattern, to keep the MCP tool schema small.
const ScheduledTaskOnceSchedule = Schema.Struct({
  type: Schema.Literal("once"),
  runAt: TrimmedNonEmptyString.check(
    Schema.makeFilter(
      (value) => isIsoWithOffset(value) || "Expected an ISO date and time with an offset.",
    ),
  ),
});

const ScheduledTaskWebhookSignatureFields = {
  header: TrimmedNonEmptyString.annotate({
    description: "Header with the signature, such as x-hub-signature-256.",
  }),
  encoding: Schema.Literals(["hex", "base64"]),
  prefix: Schema.String.annotate({
    description: "Text before the digest, e.g. 'sha256='. Empty for none.",
  }),
};

export const ScheduledTaskWebhookSignature = Schema.Struct(
  ScheduledTaskWebhookSignatureFields,
).annotate({ description: "HMAC-SHA256 check on the raw body." });
export type ScheduledTaskWebhookSignature = typeof ScheduledTaskWebhookSignature.Type;

/** Matches how long the relay holds a request for an offline environment. */
export const MAX_WEBHOOK_DELIVERY_AGE_MINUTES = 24 * 60;

const WebhookMaxDeliveryAgeMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }),
).annotate({
  description: "Skip requests held offline longer than this. Omit to run all.",
});

export function isWebhookDedupeTemplate(template: string): boolean {
  const placeholders = /\{\{([^{}]*)\}\}/g;
  const matches = [...template.matchAll(placeholders)];
  const remainder = template.replace(placeholders, "");
  return (
    matches.length > 0 &&
    matches.every(([, expression]) =>
      /^(?:(?:body|headers|query)(?:\.\s*[^.\s][^.]*)*|request)$/.test(expression!.trim()),
    ) &&
    !remainder.includes("{{") &&
    !remainder.includes("}}")
  );
}

const WebhookDedupeTemplate = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      isWebhookDedupeTemplate(value) ||
      "Expected at least one request placeholder ({{body.<path>}}, {{headers.<name>}}, {{query.<name>}} or {{request}}), such as {{body.id}}.",
  ),
);

const ScheduledTaskWebhookDedupe = Schema.Struct({
  replayKey: Schema.optional(WebhookDedupeTemplate),
  coalesceKey: Schema.optional(WebhookDedupeTemplate),
  coalesceWindowSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })),
  ),
}).annotate({
  description: "Key templates such as {{body.id}}. Window in seconds, default 120.",
});

export const MAX_WEBHOOK_FILTERS = 16;

/** Accept legacy empty or trailing dot segments so existing saved tasks stay readable. */
const LegacyWebhookFilterPath = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(body|headers|query)(\.|$)/),
);

const WebhookFilterPath = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(body|headers|query)(\.\s*[^.\s][^.]*)*$/),
);

/**
 * Forms edit an `in` list as comma-separated text, so a value that has no
 * comma and no surrounding whitespace survives that round trip unchanged.
 */
const WebhookFilterListValue = Schema.String.check(
  Schema.isPattern(/^[^,\s](?:[^,]*[^,\s])?$/),
).annotate({ description: "Non-empty, without commas or surrounding whitespace." });

const makeScheduledTaskWebhookFilter = (path: typeof WebhookFilterPath) =>
  Schema.Union([
    Schema.Struct({
      path,
      op: Schema.Literals(["equals", "notEquals", "startsWith"]),
      value: Schema.String,
    }),
    Schema.Struct({
      path,
      op: Schema.Literal("in"),
      value: Schema.Array(WebhookFilterListValue).check(Schema.isMinLength(1)),
    }),
    Schema.Struct({ path, op: Schema.Literal("exists") }),
  ]).annotate({
    description:
      "Path: `headers.x-event` or `body.action`. String compare. Objects pass only 'exists'. A `[]` segment matches any array item. `notEquals` passes only if no item equals.",
  });

export const ScheduledTaskWebhookFilter = makeScheduledTaskWebhookFilter(LegacyWebhookFilterPath);
export type ScheduledTaskWebhookFilter = typeof ScheduledTaskWebhookFilter.Type;
export type ScheduledTaskWebhookFilterOp = ScheduledTaskWebhookFilter["op"];

export const ScheduledTaskUpsertWebhookFilter = makeScheduledTaskWebhookFilter(WebhookFilterPath);

const makeScheduledTaskWebhookFilters = (filter: typeof ScheduledTaskWebhookFilter) =>
  Schema.Array(filter).check(Schema.isMaxLength(MAX_WEBHOOK_FILTERS)).annotate({
    description: "All must match. Max 16. Omitted: keep stored. [] clears.",
  });

const ScheduledTaskWebhookFilters = makeScheduledTaskWebhookFilters(ScheduledTaskWebhookFilter);
const ScheduledTaskUpsertWebhookFilters = makeScheduledTaskWebhookFilters(
  ScheduledTaskUpsertWebhookFilter,
);

const ScheduledTaskWebhookSchedule = Schema.Struct({
  type: Schema.Literal("webhook"),
  signature: Schema.NullOr(ScheduledTaskWebhookSignature),
  maxDeliveryAgeMinutes: Schema.optional(Schema.NullOr(WebhookMaxDeliveryAgeMinutes)),
  dedupe: Schema.optional(ScheduledTaskWebhookDedupe),
  filters: Schema.optional(ScheduledTaskWebhookFilters),
}).annotate({
  description: "Run on each webhook request.",
});

const ScheduledTaskUpsertWebhookSchedule = Schema.Struct({
  type: Schema.Literal("webhook"),
  signature: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        ...ScheduledTaskWebhookSignatureFields,
        secret: Schema.optional(TrimmedNonEmptyString).annotate({
          description: "Default: stored secret.",
        }),
        secretRef: Schema.optional(SecretRef).annotate({
          description: "From `request_secret`. Instead of `secret`. Spent by this save.",
        }),
      }),
    ),
  ).annotate({
    description: "Omit for URL token only.",
  }),
  maxDeliveryAgeMinutes: Schema.optional(Schema.NullOr(WebhookMaxDeliveryAgeMinutes)),
  dedupe: Schema.optional(ScheduledTaskWebhookDedupe),
  filters: Schema.optional(ScheduledTaskUpsertWebhookFilters),
}).annotate({
  description:
    "Run per webhook request. Prompt can use {{body.path}}, {{headers.name}}, {{query.name}}, {{body}}, {{request}}.",
});

const SlackChannel = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
  description: "Slack channel id, such as C0123ABCD.",
});

const AllowBots = Schema.optional(Schema.Boolean).annotate({
  description:
    "Also run for messages from bots, this one included. Default false. Bot-to-bot chains still stop after 3 hops.",
});

const TriggerRegex = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.makeFilter((value) => {
    try {
      return new RegExp(value, "iu") instanceof RegExp;
    } catch {
      return "Expected a valid regular expression.";
    }
  }),
);

/** A message in one Slack channel the bot's Slack app is in. */
const ScheduledTaskSlackMessageSchedule = Schema.Struct({
  type: Schema.Literal("slack_message"),
  botId: BotId.annotate({ description: "The bot whose Slack app listens." }),
  channel: SlackChannel,
  keyword: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
    description: "Run only when the text contains this, ignoring case.",
  }),
  regex: Schema.optional(TriggerRegex).annotate({
    description: "Run only when the text matches, ignoring case.",
  }),
  allowBots: AllowBots,
}).annotate({ description: "Run on each matching Slack message. Prompt can use {{body.text}}." });

const ScheduledTaskSlackMentionSchedule = Schema.Struct({
  type: Schema.Literal("slack_mention"),
  botId: BotId.annotate({ description: "The bot whose Slack app is mentioned." }),
  channel: Schema.optional(SlackChannel).annotate({ description: "Default: any channel." }),
  allowBots: AllowBots,
}).annotate({
  description:
    "Run when someone mentions the bot in Slack, instead of a conversation. Prompt can use {{body.text}}.",
});

const GITHUB_TRIGGER_EVENTS = [
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "check_run",
  "check_suite",
  "workflow_run",
  "status",
  "push",
] as const;

const GitHubTriggerFields = {
  type: Schema.Literal("github"),
  events: Schema.Array(Schema.Literals(GITHUB_TRIGGER_EVENTS)).check(Schema.isMinLength(1)),
  actions: Schema.optional(Schema.Array(TrimmedNonEmptyString)).annotate({
    description: "Such as opened, synchronize, completed. Default: any.",
  }),
  repos: Schema.optional(Schema.Array(TrimmedNonEmptyString)).annotate({
    description: "owner/name. Default: any.",
  }),
  branches: Schema.optional(Schema.Array(TrimmedNonEmptyString)).annotate({
    description: "A PR's base branch, a check's or push's branch. Default: any.",
  }),
  allowBots: AllowBots,
  maxDeliveryAgeMinutes: Schema.optional(Schema.NullOr(WebhookMaxDeliveryAgeMinutes)),
};

/** A GitHub webhook: a webhook trigger with GitHub's signature, delivery id and event filters. */
const ScheduledTaskGitHubSchedule = Schema.Struct(GitHubTriggerFields).annotate({
  description: "Run on matching GitHub PR and CI webhook events.",
});

const ScheduledTaskUpsertGitHubSchedule = Schema.Struct({
  ...GitHubTriggerFields,
  secret: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "The GitHub webhook secret. Default: stored secret.",
  }),
  secretRef: Schema.optional(SecretRef).annotate({
    description: "From `request_secret`. Instead of `secret`. Spent by this save.",
  }),
}).annotate({
  description:
    "Run on matching GitHub PR and CI webhook events. Prompt can use {{body.path}} and {{headers.x-github-event}}.",
});

/** Mail arriving in the bot's own mailbox. */
const ScheduledTaskGmailReceivedSchedule = Schema.Struct({
  type: Schema.Literal("gmail_received"),
  botId: BotId.annotate({ description: "The bot whose mailbox is watched." }),
  from: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Run only for senders containing this, ignoring case.",
  }),
  subjectContains: Schema.optional(TrimmedNonEmptyString),
  allowBots: AllowBots,
}).annotate({
  description:
    "Run on each new message in the bot's mailbox. Prompt can use {{body.from}}, {{body.subject}}, {{body.snippet}}.",
});

export type ScheduledTaskEventSchedule =
  | typeof ScheduledTaskSlackMessageSchedule.Type
  | typeof ScheduledTaskSlackMentionSchedule.Type
  | typeof ScheduledTaskGitHubSchedule.Type
  | typeof ScheduledTaskGmailReceivedSchedule.Type;

/** Schedules the webhook endpoint serves: a URL token, an optional secret and the delivery log. */
export function isWebhookBackedSchedule(schedule: { readonly type: string }): boolean {
  return schedule.type === "webhook" || schedule.type === "github";
}

/**
 * Where the host posts a routine's final answer. The run's model never posts these itself.
 * `thread: "trigger"` and an omitted PR address mean the Slack thread or PR that triggered the run.
 */
export const ScheduledTaskOutput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("slack_post"),
    botId: BotId,
    channel: Schema.optional(SlackChannel),
    threadTs: Schema.optional(TrimmedNonEmptyString),
    thread: Schema.optional(Schema.Literal("trigger")),
  }).check(
    Schema.makeFilter(
      (output) =>
        (output.thread === "trigger") !== (output.channel !== undefined) ||
        "Give a channel, or thread 'trigger', not both.",
    ),
  ),
  Schema.Struct({
    type: Schema.Literal("pr_comment"),
    repo: Schema.optional(TrimmedNonEmptyString.check(Schema.isPattern(/^[^/\s]+\/[^/\s]+$/))),
    pr: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  }).check(
    Schema.makeFilter(
      (output) =>
        (output.repo === undefined) === (output.pr === undefined) ||
        "Give repo and pr together, or neither for the triggering PR.",
    ),
  ),
  Schema.Struct({
    type: Schema.Literal("team_relay_post"),
    botId: BotId,
    groupId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("none") }),
]);
export type ScheduledTaskOutput = typeof ScheduledTaskOutput.Type;

const ScheduledTaskOutputs = Schema.Array(ScheduledTaskOutput)
  .check(Schema.isMaxLength(4))
  .annotate({ description: "Where the host posts the run's final answer. Default: none." });

/** Accept legacy sub-minute schedules so users can still manage them. */
export const ScheduledTaskSchedule = Schema.Union([
  ScheduledTaskIntervalSchedule,
  ScheduledTaskFixedTimeSchedule,
  ScheduledTaskOnceSchedule,
  ScheduledTaskWebhookSchedule,
  ScheduledTaskSlackMessageSchedule,
  ScheduledTaskSlackMentionSchedule,
  ScheduledTaskGitHubSchedule,
  ScheduledTaskGmailReceivedSchedule,
]);
export type ScheduledTaskSchedule = typeof ScheduledTaskSchedule.Type;

/** Runs come from an event (Slack, GitHub, mail), never from the clock or a plain webhook. */
export function isScheduledTaskEventSchedule(
  schedule: ScheduledTaskSchedule,
): schedule is ScheduledTaskEventSchedule {
  return (
    schedule.type === "slack_message" ||
    schedule.type === "slack_mention" ||
    schedule.type === "github" ||
    schedule.type === "gmail_received"
  );
}

export const ScheduledTaskUpsertSchedule = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("interval"),
    everyMs: ScheduledTaskIntervalMs.check(
      Schema.isGreaterThanOrEqualTo(MIN_SCHEDULED_TASK_INTERVAL_MS),
    ).annotate({
      description: "Min 60000.",
    }),
  }),
  ScheduledTaskFixedTimeSchedule,
  ScheduledTaskOnceSchedule,
  ScheduledTaskUpsertWebhookSchedule,
  ScheduledTaskSlackMessageSchedule,
  ScheduledTaskSlackMentionSchedule,
  ScheduledTaskUpsertGitHubSchedule,
  ScheduledTaskGmailReceivedSchedule,
]);
export type ScheduledTaskUpsertSchedule = typeof ScheduledTaskUpsertSchedule.Type;

export const ScheduledTaskRunStatus = Schema.Literals(["never", "running", "succeeded", "failed"]);
export type ScheduledTaskRunStatus = typeof ScheduledTaskRunStatus.Type;

export const ScheduledTaskSendMode = Schema.Literals(["queue", "auto"]);
export type ScheduledTaskSendMode = typeof ScheduledTaskSendMode.Type;

export const ScheduledTaskWebhookEndpoint = Schema.Struct({
  path: TrimmedNonEmptyString,
  url: Schema.NullOr(TrimmedNonEmptyString),
  hasSecret: Schema.Boolean,
});
export type ScheduledTaskWebhookEndpoint = typeof ScheduledTaskWebhookEndpoint.Type;

/**
 * Where runs go. One-thread modes launch their thread on the first run and keep it; `fresh_session`
 * starts each later run in a new provider session there.
 */
export const ScheduledTaskThreadMode = Schema.Literals(["new_thread", "continue", "fresh_session"]);
export type ScheduledTaskThreadMode = typeof ScheduledTaskThreadMode.Type;

/** Servers before thread modes omit it; their bound tasks continue the conversation. */
export function scheduledTaskThreadMode(
  task: Pick<ScheduledTask, "threadId" | "threadMode">,
): ScheduledTaskThreadMode {
  return task.threadMode ?? (task.threadId === null ? "new_thread" : "continue");
}

/** An IANA zone such as Europe/Berlin; checked against the runtime's zone database. */
export const ScheduledTaskTimeZone = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value) => isKnownTimeZone(value) || "Expected an IANA time zone."),
);

function isKnownTimeZone(value: string): boolean {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

/** Fields a routine (a task a bot owns) adds; ordinary tasks may use the one-off ones too. */
const ScheduledTaskRoutineFields = {
  /** The bot that owns this task, making it one of the bot's routines. */
  botId: Schema.optionalKey(BotId),
  /** Fixed times resolve in this zone. Omitted: the server's zone. */
  timeZone: Schema.optionalKey(ScheduledTaskTimeZone),
  /** After this time the task deletes itself instead of running. */
  expiresAt: Schema.optionalKey(IsoDateTime),
  /** Runs left; the task deletes itself once the last one is dispatched. */
  runsRemaining: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** A routine's model, effort and speed; omitted runs on the bot's own selection. */
  modelOverride: Schema.optionalKey(ModelSelection),
  /** Estimated spend in USD at which a run is stopped. Omitted: the bot's default cap. */
  costCapUsd: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
};

/** The mode a run sends with. Only a continuing conversation has a turn to join; the rest queue. */
export function scheduledTaskEffectiveSendMode(
  task: Pick<ScheduledTask, "threadId" | "threadMode" | "sendMode">,
): ScheduledTaskSendMode {
  return scheduledTaskThreadMode(task) === "continue" ? task.sendMode : "queue";
}

export const ScheduledTask = Schema.Struct({
  id: ScheduledTaskId,
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  projectId: ProjectId,
  threadId: Schema.NullOr(ThreadId),
  threadMode: Schema.optional(ScheduledTaskThreadMode),
  // Older servers omit it; they always queue.
  sendMode: ScheduledTaskSendMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("queue" as const)),
  ),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  /** The thread whose agent scheduled it, when a person did not. */
  createdFrom: Schema.optional(OrchestrationV2ThreadReference),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  lastRunError: Schema.NullOr(Schema.String),
  /** The last run's message still waits in the thread queue, so the agent has not read it. */
  lastRunQueued: Schema.optional(Schema.Boolean),
  /** The last run was sent and its turn has not ended, so its status is not final yet. */
  lastRunInProgress: Schema.optional(Schema.Boolean),
  runCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Shell command run before each scheduled run; the run starts only if it exits 0. */
  gateScript: Schema.optional(TrimmedNonEmptyString),
  webhook: Schema.optional(ScheduledTaskWebhookEndpoint),
  outputs: Schema.optional(ScheduledTaskOutputs),
  /** Why the task cannot run regardless of `enabled`, such as a managed policy refusing webhooks. */
  blockedByPolicy: Schema.optionalKey(Schema.String),
  ...ScheduledTaskRoutineFields,
  /** In a bot's thread, the bot's skills this task's runs load; absent loads all of them. */
  skills: Schema.optionalKey(Schema.Array(BotSkillName)),
});
export type ScheduledTask = typeof ScheduledTask.Type;

/** The last run's status, or `queued` while its accepted message still waits behind a turn. */
export const reportedScheduledRunStatus = (
  task: Pick<ScheduledTask, "lastRunStatus" | "lastRunQueued" | "lastRunInProgress">,
): ScheduledTaskRunStatus | "queued" =>
  task.lastRunStatus !== "succeeded"
    ? task.lastRunStatus
    : task.lastRunQueued === true
      ? "queued"
      : task.lastRunInProgress === true
        ? "running"
        : "succeeded";

export const ScheduledTaskListInput = Schema.Struct({});
export type ScheduledTaskListInput = typeof ScheduledTaskListInput.Type;

export const ScheduledTaskListResult = Schema.Struct({
  tasks: ForwardCompatibleArray(ScheduledTask),
  /** The server's IANA zone for fixed-time schedules. Absent from older servers. */
  timeZone: Schema.optional(TrimmedNonEmptyString),
});
export type ScheduledTaskListResult = typeof ScheduledTaskListResult.Type;

export const ScheduledTaskUpsertInput = Schema.Struct({
  id: Schema.optional(ScheduledTaskId),
  requireExisting: Schema.optional(Schema.Boolean).annotate({
    description:
      "Reject the save if the task no longer exists, for edits based on an earlier read.",
  }),
  commandId: Schema.optional(CommandId),
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskUpsertSchedule,
  projectId: ProjectId,
  /** Omitted or null: keep the stored thread, which a first run may have bound since the form opened. */
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  /** True with no `threadId`: the user cleared the thread, so the next run starts one. */
  unbindThread: Schema.optional(Schema.Boolean),
  /** Omitted: keep the stored mode, or derive it from `threadId` for a new or rebound task. */
  threadMode: Schema.optional(ScheduledTaskThreadMode),
  sendMode: Schema.optional(ScheduledTaskSendMode),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  /** Omitted: keep the stored command, or none for a new task. Null clears it. */
  gateScript: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  createdBy: Schema.optional(OrchestrationV2Actor),
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  // Omitted keeps the stored value, so editors that predate routines cannot drop them; null clears.
  botId: Schema.optionalKey(Schema.NullOr(ScheduledTaskRoutineFields.botId.schema)),
  timeZone: Schema.optionalKey(Schema.NullOr(ScheduledTaskTimeZone)),
  expiresAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  runsRemaining: Schema.optionalKey(Schema.NullOr(ScheduledTaskRoutineFields.runsRemaining.schema)),
  modelOverride: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  costCapUsd: Schema.optionalKey(Schema.NullOr(ScheduledTaskRoutineFields.costCapUsd.schema)),
  /** Omitted keeps the stored list; null clears it, so runs load every skill. */
  skills: Schema.optional(Schema.NullOr(Schema.Array(BotSkillName))),
  /** Omitted: keep the stored outputs. [] clears. */
  outputs: Schema.optional(ScheduledTaskOutputs),
  /** Kept from the save that creates the task; later saves do not change it. */
  createdFrom: Schema.optional(OrchestrationV2ThreadReference),
});
export type ScheduledTaskUpsertInput = typeof ScheduledTaskUpsertInput.Type;

export const ScheduledTaskSetEnabledInput = Schema.Struct({
  id: ScheduledTaskId,
  enabled: Schema.Boolean,
});
export type ScheduledTaskSetEnabledInput = typeof ScheduledTaskSetEnabledInput.Type;

export const ScheduledTaskDeleteInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskDeleteInput = typeof ScheduledTaskDeleteInput.Type;

export const ScheduledTaskRunNowInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskRunNowInput = typeof ScheduledTaskRunNowInput.Type;

export const ScheduledTaskRotateWebhookTokenInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskRotateWebhookTokenInput = typeof ScheduledTaskRotateWebhookTokenInput.Type;

export const ScheduledTaskWebhookDeliveryId = TrimmedNonEmptyString.pipe(
  Schema.brand("ScheduledTaskWebhookDeliveryId"),
);
export type ScheduledTaskWebhookDeliveryId = typeof ScheduledTaskWebhookDeliveryId.Type;

export const ScheduledTaskWebhookDeliveryOutcome = Schema.Literals([
  "accepted",
  "dispatch_failed",
  "duplicate",
  "coalesced",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
  "filtered",
]);
export type ScheduledTaskWebhookDeliveryOutcome = typeof ScheduledTaskWebhookDeliveryOutcome.Type;

export const ScheduledTaskWebhookDeliverySummary = Schema.Struct({
  id: ScheduledTaskWebhookDeliveryId,
  taskId: ScheduledTaskId,
  receivedAt: IsoDateTime,
  method: TrimmedNonEmptyString,
  contentType: Schema.NullOr(Schema.String),
  bodyBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  // Any string, so an outcome added later doesn't break a client's whole list.
  outcome: Schema.Union([ScheduledTaskWebhookDeliveryOutcome, Schema.String]),
  signatureVerified: Schema.Boolean,
  pendingWindow: Schema.optional(Schema.Boolean),
  missingFields: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type ScheduledTaskWebhookDeliverySummary = typeof ScheduledTaskWebhookDeliverySummary.Type;

export const ScheduledTaskWebhookDelivery = Schema.Struct({
  ...ScheduledTaskWebhookDeliverySummary.fields,
  query: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.String,
  bodyTruncated: Schema.Boolean,
  renderedPrompt: Schema.NullOr(Schema.String),
});
export type ScheduledTaskWebhookDelivery = typeof ScheduledTaskWebhookDelivery.Type;

export const ScheduledTaskListWebhookDeliveriesInput = Schema.Struct({
  id: ScheduledTaskId,
  /**
   * Sent by clients that decode any outcome. Shipped clients decode a closed
   * list and fail on the whole response, so without it the server leaves out
   * rows with outcomes they don't know.
   */
  acceptAnyOutcome: Schema.optional(Schema.Boolean),
});
export type ScheduledTaskListWebhookDeliveriesInput =
  typeof ScheduledTaskListWebhookDeliveriesInput.Type;

export const ScheduledTaskListWebhookDeliveriesResult = Schema.Struct({
  deliveries: Schema.Array(ScheduledTaskWebhookDeliverySummary),
});
export type ScheduledTaskListWebhookDeliveriesResult =
  typeof ScheduledTaskListWebhookDeliveriesResult.Type;

export const ScheduledTaskGetWebhookDeliveryInput = Schema.Struct({
  id: ScheduledTaskId,
  deliveryId: ScheduledTaskWebhookDeliveryId,
  acceptAnyOutcome: Schema.optional(Schema.Boolean),
});
export type ScheduledTaskGetWebhookDeliveryInput = typeof ScheduledTaskGetWebhookDeliveryInput.Type;

export const ScheduledTaskGetWebhookDeliveryResult = Schema.Struct({
  delivery: ScheduledTaskWebhookDelivery,
});
export type ScheduledTaskGetWebhookDeliveryResult =
  typeof ScheduledTaskGetWebhookDeliveryResult.Type;

export const ScheduledTaskMutationResult = Schema.Struct({
  task: ScheduledTask,
});
export type ScheduledTaskMutationResult = typeof ScheduledTaskMutationResult.Type;

export const ScheduledTaskDeleteResult = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskDeleteResult = typeof ScheduledTaskDeleteResult.Type;

export const ScheduledTaskRunNowResult = Schema.Struct({
  task: ScheduledTask,
});
export type ScheduledTaskRunNowResult = typeof ScheduledTaskRunNowResult.Type;

export class ScheduledTaskError extends Schema.TaggedError<ScheduledTaskError>()(
  "ScheduledTaskError",
  {
    message: Schema.String,
    taskId: Schema.optional(ScheduledTaskId),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
