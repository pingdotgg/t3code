import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const isBotProviderDriver = (driver: string) =>
  driver === "claudeAgent" || driver === "codex";

export const isBuiltInBotTemplateId = (id: string) => id === "probe" || id === "upstream-sync";

export const isBotCredentialReferenceName = (value: string) =>
  /^[A-Z][A-Z0-9_]{1,63}$/.test(value) && !/\s/.test(value);

export const BotId = TrimmedNonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;
export const ScheduleId = TrimmedNonEmptyString.pipe(Schema.brand("ScheduleId"));
export type ScheduleId = typeof ScheduleId.Type;
export const BotRunId = TrimmedNonEmptyString.pipe(Schema.brand("BotRunId"));
export type BotRunId = typeof BotRunId.Type;
export const CredentialRef = Schema.String.pipe(Schema.brand("CredentialRef"));
export type CredentialRef = typeof CredentialRef.Type;

// Token names follow Pi Bot v0.2.0. See docs/plugins/pi-bot/NOTICE.
export const AvatarShape = Schema.Literals([
  "blob",
  "pill",
  "drop",
  "pebble",
  "flower",
  "cloud",
  "ghost",
  "cat",
  "hex",
  "circle",
  "bean",
  "tri",
]);
export type AvatarShape = typeof AvatarShape.Type;
export const AvatarColor = Schema.Literals([
  "orange",
  "amber",
  "blue",
  "violet",
  "pink",
  "teal",
  "green",
  "brown",
  "ink",
  "gray",
]);
export type AvatarColor = typeof AvatarColor.Type;
export const AvatarEyes = Schema.Literals(["marks", "dot", "oval", "pixel", "sleepy"]);
export type AvatarEyes = typeof AvatarEyes.Type;
export const BotAvatar = Schema.Struct({
  shape: AvatarShape,
  color: AvatarColor,
  eyes: AvatarEyes,
});
export type BotAvatar = typeof BotAvatar.Type;

const ScheduleDefinition = Schema.Struct({ cron: Schema.String, prompt: Schema.String });
export const BotScheduleResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["running", "succeeded", "silent_failure", "errored", "timed_out"]),
    dueAt: IsoDateTime,
    runId: BotRunId,
  }),
  Schema.Struct({ status: Schema.Literal("skipped"), dueAt: IsoDateTime, reason: Schema.String }),
]);
export type BotScheduleResult = typeof BotScheduleResult.Type;

export const BotSchedule = Schema.Struct({
  ...ScheduleDefinition.fields,
  id: ScheduleId,
  enabled: Schema.Boolean,
  nextDueAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  lastResult: Schema.optionalKey(Schema.NullOr(BotScheduleResult)),
});
export type BotSchedule = typeof BotSchedule.Type;

export const BotSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("template"), templateId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("manual") }),
]);
export type BotSource = typeof BotSource.Type;
export const BotCreator = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("plugin"), pluginId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("agent"), threadId: ThreadId }),
]);
export const Bot = Schema.Struct({
  id: BotId,
  name: Schema.String,
  avatar: BotAvatar,
  homeProjectId: ProjectId,
  conversationThreadId: Schema.NullOr(ThreadId),
  modelSelection: ModelSelection,
  credentialRefs: Schema.Array(Schema.String),
  allowedTopics: Schema.Array(Schema.String),
  schedules: Schema.Array(BotSchedule),
  source: BotSource,
  status: Schema.Literals(["disabled", "enabled", "deleted"]),
  createdBy: BotCreator,
});
export type Bot = typeof Bot.Type;

export const BotPatch = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  modelSelection: Schema.optionalKey(ModelSelection),
  credentialRefs: Schema.optionalKey(Schema.Array(Schema.String)),
  allowedTopics: Schema.optionalKey(Schema.Array(Schema.String)),
  schedules: Schema.optionalKey(Schema.Array(ScheduleDefinition)),
});
export type BotPatch = typeof BotPatch.Type;
export const CreateBotInput = Schema.Struct({
  ...BotPatch.fields,
  from: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("template"), templateId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("manual"), prompt: Schema.String }),
  ]),
});
export type CreateBotInput = typeof CreateBotInput.Type;

export const TemplateManifest = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  defaultAvatar: Schema.optionalKey(BotAvatar),
  allowedTopics: Schema.Array(Schema.String),
  defaultSchedules: Schema.Array(ScheduleDefinition),
  credentialRefs: Schema.Array(Schema.String),
});
export type TemplateManifest = typeof TemplateManifest.Type;
export const TemplateVersion = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("git"), sha: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("digest"), sha256: Schema.String }),
]);
export type TemplateVersion = typeof TemplateVersion.Type;
export const BotTemplateDetail = Schema.Struct({
  manifest: TemplateManifest,
  version: TemplateVersion,
  source: Schema.Literals(["built-in", "imported"]),
  soul: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
});
export const LoadedTemplate = Schema.Struct({
  manifest: TemplateManifest,
  soul: Schema.String,
  prompt: Schema.String,
  version: TemplateVersion,
  dir: Schema.String,
});
export type LoadedTemplate = typeof LoadedTemplate.Type;

export const BotRunTrigger = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("schedule"), scheduleId: ScheduleId, dueAt: IsoDateTime }),
  Schema.Struct({ kind: Schema.Literal("manual"), by: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("plugin"), pluginId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("agent"), threadId: ThreadId }),
]);
export type BotRunTrigger = typeof BotRunTrigger.Type;
export const BotRunOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("running") }),
  Schema.Struct({ status: Schema.Literal("succeeded"), summary: Schema.String }),
  Schema.Struct({ status: Schema.Literal("silent_failure") }),
  Schema.Struct({ status: Schema.Literal("errored"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("timed_out") }),
]);
export type BotRunOutcome = typeof BotRunOutcome.Type;
export const BotRun = Schema.Struct({
  id: BotRunId,
  botId: BotId,
  trigger: BotRunTrigger,
  input: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  threadState: Schema.optionalKey(Schema.Literals(["opened", "not_started", "deleted"])),
  templateVersion: Schema.NullOr(TemplateVersion),
  startedAt: IsoDateTime,
  startReceivedAt: Schema.NullOr(IsoDateTime),
  finishReceivedAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
  outcome: BotRunOutcome,
  outputCount: NonNegativeInt,
});
export type BotRun = typeof BotRun.Type;
export const RunStartReceipt = Schema.Struct({
  botRunId: BotRunId,
  homeDir: Schema.String,
  memoryFile: Schema.String,
  templateDir: Schema.String,
  templateVersion: Schema.String,
  credentialRefs: Schema.Array(Schema.String),
  allowedTopics: Schema.Array(Schema.String),
  input: Schema.NullOr(Schema.String),
});
export type RunStartReceipt = typeof RunStartReceipt.Type;
export const BotRunPage = Schema.Struct({
  before: Schema.optionalKey(IsoDateTime),
  limit: PositiveInt,
});
export type BotRunPage = typeof BotRunPage.Type;

export const MessageSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("bot_run"), botRunId: BotRunId, botId: BotId }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("plugin"), pluginId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("host") }),
]);
export type MessageSource = typeof MessageSource.Type;
export const TopicMessage = Schema.Struct({
  id: Schema.String,
  seq: PositiveInt,
  topic: Schema.String,
  source: MessageSource,
  dedupeKey: Schema.String,
  payload: Schema.Unknown,
  createdAt: IsoDateTime,
});
export type TopicMessage = typeof TopicMessage.Type;
export const EmitInput = Schema.Struct({
  topic: Schema.String,
  payload: Schema.Unknown,
  dedupeKey: Schema.optionalKey(Schema.String),
});
export type EmitInput = typeof EmitInput.Type;
export const TopicEmitResult = Schema.Struct({ message: TopicMessage, duplicate: Schema.Boolean });
export type TopicEmitResult = typeof TopicEmitResult.Type;
export const TopicPage = Schema.Struct({
  afterSeq: Schema.optionalKey(NonNegativeInt),
  limit: PositiveInt,
});
export type TopicPage = typeof TopicPage.Type;

export const ActivityPayload = Schema.Struct({
  summary: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  basis: Schema.String,
  undo: Schema.optionalKey(
    Schema.Struct({
      hint: Schema.String,
      data: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});
export type ActivityPayload = typeof ActivityPayload.Type;
export const InboxPayload = Schema.Struct({
  title: Schema.String,
  detail: Schema.String,
  basis: Schema.String,
  proposedAction: Schema.String,
});
export type InboxPayload = typeof InboxPayload.Type;
const ActivityUndo = Schema.Struct({ at: IsoDateTime, by: Schema.Literal("user") });
export const ActivityItem = Schema.Struct({
  message: TopicMessage,
  undone: Schema.NullOr(ActivityUndo),
});
export type ActivityItem = typeof ActivityItem.Type;
export const ActivitySummary = Schema.Struct({
  id: TopicMessage.fields.id,
  seq: TopicMessage.fields.seq,
  topic: TopicMessage.fields.topic,
  source: TopicMessage.fields.source,
  createdAt: TopicMessage.fields.createdAt,
  summary: Schema.String,
  undoable: Schema.Boolean,
  undone: Schema.NullOr(ActivityUndo),
});
export type ActivitySummary = typeof ActivitySummary.Type;

export const BotProbeReport = Schema.Struct({
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      passed: Schema.Boolean,
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type BotProbeReport = typeof BotProbeReport.Type;

const AdoptInbox = Schema.Struct({ kind: Schema.Literal("adopted") });
const RejectInbox = Schema.Struct({ kind: Schema.Literal("rejected"), reason: Schema.String });
export const DecideInboxInput = Schema.Union([AdoptInbox, RejectInbox]);
export type DecideInboxInput = typeof DecideInboxInput.Type;
const InboxDecision = Schema.Union([
  Schema.Struct({ ...AdoptInbox.fields, at: IsoDateTime }),
  Schema.Struct({ ...RejectInbox.fields, at: IsoDateTime }),
]);
export const InboxItem = Schema.Struct({
  message: TopicMessage,
  decision: Schema.NullOr(InboxDecision),
});
export type InboxItem = typeof InboxItem.Type;
export const ActivityUndoneNotification = Schema.Struct({
  message: TopicMessage,
  undone: ActivityUndo,
});
export type ActivityUndoneNotification = typeof ActivityUndoneNotification.Type;
export const InboxDecidedNotification = Schema.Struct({
  message: TopicMessage,
  decision: InboxDecision,
});
export type InboxDecidedNotification = typeof InboxDecidedNotification.Type;
export const DeskFilter = Schema.Struct({
  botId: Schema.optionalKey(BotId),
  sourceKind: Schema.optionalKey(Schema.Literals(["bot_run", "thread", "plugin", "user", "host"])),
  topic: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(IsoDateTime),
});
export type DeskFilter = typeof DeskFilter.Type;
export const DeskPage = Schema.Struct({
  beforeSeq: Schema.optionalKey(PositiveInt),
  limit: PositiveInt,
});
export type DeskPage = typeof DeskPage.Type;
export const InboxState = Schema.Literals(["pending", "decided"]);
export type InboxState = typeof InboxState.Type;
export const InboxSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("deleted") }),
  Schema.Struct({ kind: Schema.Literal("forbidden") }),
  Schema.Struct({ kind: Schema.Literal("none") }),
]);
export type InboxSource = typeof InboxSource.Type;

export const BotThreadLink = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  relation: Schema.Literals(["conversation", "run", "launched", "handed_to"]),
  at: IsoDateTime,
});
export type BotThreadLink = typeof BotThreadLink.Type;
export const BotThreadAction = Schema.Literals(["send", "stop", "end"]);
export type BotThreadAction = typeof BotThreadAction.Type;
export const BotConversation = Schema.Struct({ threadId: ThreadId, created: Schema.Boolean });
export type BotConversation = typeof BotConversation.Type;

const botHomeProjectPrefix = "bot-home:";
const botConversationThreadPrefix = "bot-conversation:";

export const botHomeProjectId = (botId: BotId): ProjectId =>
  ProjectId.make(`${botHomeProjectPrefix}${botId}`);

export const isBotHomeProject = (projectId: ProjectId): boolean =>
  projectId.startsWith(botHomeProjectPrefix);

export const botConversationThreadId = (botId: BotId, ordinal: number): ThreadId =>
  ThreadId.make(`${botConversationThreadPrefix}${botId}:${ordinal}`);

export const isBotConversationThread = (threadId: ThreadId): boolean =>
  threadId.startsWith(botConversationThreadPrefix);

export interface PluginBotBus {
  publish(topic: string, payload: unknown, opts?: { dedupeKey?: string }): Promise<TopicMessage>;
  subscribe(topic: string, handler: (message: TopicMessage) => void | Promise<void>): () => void;
  read(
    topic: string,
    page?: { afterSeq?: number; limit?: number },
  ): Promise<readonly TopicMessage[]>;
}
export interface PluginBots {
  list(): Promise<readonly Bot[]>;
  openConversation(botId: BotId): Promise<{ threadId: ThreadId }>;
  importTemplate(dir: string): Promise<TemplateManifest>;
  create(input: CreateBotInput): Promise<Bot>;
  setEnabled(botId: BotId, enabled: boolean): Promise<Bot>;
  runNow(botId: BotId, input?: string): Promise<BotRun>;
  getRun(runId: BotRunId): Promise<BotRun>;
}

export const REFRESH_BOTS_MCP_TOOL = "refresh_bots";
export const BotScheduleSetEnabledInput = Schema.Struct({
  botId: BotId,
  scheduleId: ScheduleId,
  enabled: Schema.Boolean,
});
const OptionalRunId = { runId: Schema.optionalKey(BotRunId) };
export const RefreshBotsRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("create"), input: CreateBotInput }),
  Schema.Struct({ action: Schema.Literal("setEnabled"), botId: BotId, enabled: Schema.Boolean }),
  Schema.Struct({
    action: Schema.Literal("setScheduleEnabled"),
    ...BotScheduleSetEnabledInput.fields,
  }),
  Schema.Struct({ action: Schema.Literal("runStart"), ...OptionalRunId }),
  Schema.Struct({ action: Schema.Literal("runFinish"), ...OptionalRunId, summary: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("emit"),
    ...EmitInput.fields,
    ...OptionalRunId,
    threadId: Schema.optionalKey(ThreadId),
  }),
  Schema.Struct({
    action: Schema.Literal("trigger"),
    botId: BotId,
    input: Schema.optionalKey(Schema.String),
    wait: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("probe"),
    timeoutMinutes: Schema.optionalKey(PositiveInt),
  }),
  Schema.Struct({ action: Schema.Literal("listActivity"), filter: DeskFilter, page: DeskPage }),
  Schema.Struct({ action: Schema.Literal("listInbox"), state: InboxState, page: DeskPage }),
]);
export type RefreshBotsRequest = typeof RefreshBotsRequest.Type;

export class BotNotImplementedError extends Schema.TaggedError<BotNotImplementedError>()(
  "BotNotImplementedError",
  { message: Schema.String },
) {
  static readonly stub = new BotNotImplementedError({ message: "Refresh Bots: 未实现" });
}

export class BotValidationError extends Schema.TaggedError<BotValidationError>()(
  "BotValidationError",
  { message: Schema.String },
) {}
export class TemplateError extends Schema.TaggedError<TemplateError>()("TemplateError", {
  message: Schema.String,
}) {}
export class BotNotFoundError extends Schema.TaggedError<BotNotFoundError>()("BotNotFoundError", {
  botId: BotId,
}) {}
export class BotStillEnabledError extends Schema.TaggedError<BotStillEnabledError>()(
  "BotStillEnabledError",
  { botId: BotId },
) {}
export class BotDeletedError extends Schema.TaggedError<BotDeletedError>()("BotDeletedError", {
  botId: BotId,
}) {}
export class BotBusyError extends Schema.TaggedError<BotBusyError>()("BotBusyError", {
  botId: BotId,
}) {
  override get message() {
    return "上一轮仍在运行";
  }
}
export class BotRunNotFoundError extends Schema.TaggedError<BotRunNotFoundError>()(
  "BotRunNotFoundError",
  { botRunId: BotRunId },
) {}
export class BotRunEndedError extends Schema.TaggedError<BotRunEndedError>()("BotRunEndedError", {
  botRunId: BotRunId,
}) {
  override get message() {
    return "Run 已结束";
  }
}
export class CredentialRefInvalid extends Schema.TaggedError<CredentialRefInvalid>()(
  "CredentialRefInvalid",
  {},
) {}
export class TopicNotAllowedError extends Schema.TaggedError<TopicNotAllowedError>()(
  "TopicNotAllowedError",
  { topic: Schema.String },
) {}
export class PayloadInvalidError extends Schema.TaggedError<PayloadInvalidError>()(
  "PayloadInvalidError",
  { message: Schema.String },
) {}
export class NotUndoableError extends Schema.TaggedError<NotUndoableError>()("NotUndoableError", {
  messageId: Schema.String,
}) {}
export class AlreadyUndoneError extends Schema.TaggedError<AlreadyUndoneError>()(
  "AlreadyUndoneError",
  { messageId: Schema.String },
) {}
export class AlreadyDecidedError extends Schema.TaggedError<AlreadyDecidedError>()(
  "AlreadyDecidedError",
  { messageId: Schema.String },
) {
  override get message() {
    return "已裁决";
  }
}
export class ReasonRequiredError extends Schema.TaggedError<ReasonRequiredError>()(
  "ReasonRequiredError",
  { messageId: Schema.String },
) {}
export class BotThreadNotLinkedError extends Schema.TaggedError<BotThreadNotLinkedError>()(
  "BotThreadNotLinkedError",
  { botId: BotId, threadId: ThreadId },
) {
  override get message() {
    return "这个会话不在 Bot 经手的会话中";
  }
}
export class BotThreadRunningError extends Schema.TaggedError<BotThreadRunningError>()(
  "BotThreadRunningError",
  { botId: BotId, threadId: ThreadId },
) {
  override get message() {
    return "会话仍在运行";
  }
}

export const BotThreadAttribution = Schema.Struct({
  id: BotId,
  name: Bot.fields.name,
  avatar: BotAvatar,
});
export type BotThreadAttribution = typeof BotThreadAttribution.Type;

export const BotThreadAttributionInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sender"), threadId: ThreadId }),
  Schema.Struct({
    kind: Schema.Literal("settlement"),
    threadId: ThreadId,
    settledAt: IsoDateTime,
  }),
]);
export type BotThreadAttributionInput = typeof BotThreadAttributionInput.Type;

export class BotHandoffThreadNotFoundError extends Schema.TaggedError<BotHandoffThreadNotFoundError>()(
  "BotHandoffThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message() {
    return "The thread to hand off was not found.";
  }
}
