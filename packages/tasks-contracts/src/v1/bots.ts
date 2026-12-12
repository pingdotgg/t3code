import {
  IsoDateTime,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { TaskAgent, TaskAgentConfig, TaskAgentId } from "./agents.ts";
import { TaskError, TaskId, TaskResponse } from "./tasks.ts";

const botColorIds = [
  "gray",
  "blue",
  "orange",
  "black",
  "green",
  "brown",
  "purple",
  "red",
  "teal",
  "yellow",
  "coral",
  "navy",
] as const;

// Keep this order stable: bots that never picked a portrait derive theirs from their id.
export const botPortraitIds = [
  "vermeer-girl",
  "leonardo",
  "mona-lisa",
  "venus",
  "rembrandt",
  "beethoven",
  "ada",
  "socrates",
  "frida",
  "van-gogh",
  "mozart",
  "newton",
  "shakespeare",
  "napoleon",
  "cleopatra",
  "athena",
  "the-scream",
  "american-gothic",
  "the-fifer",
  "son-of-man",
  "the-milkmaid",
  "lady-with-an-ermine",
  "girl-with-peaches",
  "the-blue-boy",
  "infanta",
  "the-swing",
  "the-astronomer",
  "the-sleeping-gypsy",
] as const;
export const BotPortraitId = Schema.Literals(botPortraitIds);
export type BotPortraitId = typeof BotPortraitId.Type;

/** The portrait of a bot that never picked one, an FNV-1a hash of its id. */
export const defaultBotPortrait = (id: string): BotPortraitId => {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return botPortraitIds[hash % botPortraitIds.length]!;
};

export const BotAppearanceStyle = Schema.Literals(["portrait", "character"]);

export const BotAppearance = Schema.Struct({
  /** Which face the UI draws. Missing draws the portrait; both configs stay either way. */
  style: Schema.optional(BotAppearanceStyle),
  /** The picked portrait. Missing draws `defaultBotPortrait`. */
  portrait: Schema.optional(BotPortraitId),
  // The shape character, drawn when `style` is "character"; older clients always draw it.
  shape: Schema.Literals([
    "drop",
    "triangle",
    "cloud",
    "circle",
    "capsule",
    "peanut",
    "diamond",
    "bean",
    "dome",
    "squircle",
    "star",
    "blob",
  ]),
  color: Schema.Literals(botColorIds),
  accessory: Schema.Literals([
    "none",
    "bowtie",
    "gentleman",
    "detective",
    "chef",
    "builder",
    "artist",
    "graduate",
    "cowboy",
    "wizard",
    "professor",
    "headphones",
    "crown",
    "pirate",
    "firefighter",
    "police",
    "nurse",
    "scientist",
    "pilot",
    "santa",
    "winter",
    "summer",
    "photographer",
    "bunny",
  ]),
});
export type BotAppearance = typeof BotAppearance.Type;

/** The look of a bot that never chose one: a capsule in a color derived from its id. */
export const defaultBotAppearance = (id: string): BotAppearance => ({
  shape: "capsule",
  color:
    botColorIds[
      [...id].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 0) % botColorIds.length
    ]!,
  accessory: "none",
});

/**
 * Who keeps the bot's memory. "agent": an agent with a memory of its own keeps it, and
 * Cue neither captures, sends nor offers memory tools; saved facts stay for a switch back.
 */
export const BotMemoryMode = Schema.Literals(["cue", "agent"]);
export type BotMemoryMode = typeof BotMemoryMode.Type;

export const BOT_LOOK_AROUND_DEFAULT_CRON = "0 9 * * 1-5" as const;
export const BOT_LOOK_AROUND_DEFAULT_STALE_DAYS = 3 as const;
export const BOT_LOOK_AROUND_MAX_FINDINGS = 5 as const;
export const BOT_LOOK_AROUND_SUPPORTED_DRIVERS = ["claudeAgent", "codex"] as const;

export const BotLookAroundStaleDays = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(30),
);
export type BotLookAroundStaleDays = typeof BotLookAroundStaleDays.Type;

export const BotLookAroundStatus = Schema.Literals(["idle", "running", "ok", "error"]);
export type BotLookAroundStatus = typeof BotLookAroundStatus.Type;

/** Read-only scheduled sweep config watching failing CI and stale PRs. */
export const BotLookAroundConfig = Schema.Struct({
  enabled: Schema.Boolean,
  cron: TrimmedNonEmptyString,
  timezone: TrimmedNonEmptyString,
  stalePrDays: BotLookAroundStaleDays,
});
export type BotLookAroundConfig = typeof BotLookAroundConfig.Type;

export const BotLookAroundState = Schema.Struct({
  ...BotLookAroundConfig.fields,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastStatus: BotLookAroundStatus,
  lastError: Schema.NullOr(Schema.String),
  lastFindingCount: NonNegativeInt,
  lastSummary: Schema.NullOr(Schema.String),
  lastThreadId: Schema.NullOr(ThreadId),
});
export type BotLookAroundState = typeof BotLookAroundState.Type;

export const BotLookAroundSaveInput = Schema.Struct({
  agentId: TaskAgentId,
  config: BotLookAroundConfig,
});
export type BotLookAroundSaveInput = typeof BotLookAroundSaveInput.Type;

export const BotLookAroundRunResult = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  findingCount: NonNegativeInt,
  createdTaskIds: Schema.Array(TaskId),
  summary: Schema.String,
});
export type BotLookAroundRunResult = typeof BotLookAroundRunResult.Type;

export const BotLookAroundStartFindingInput = Schema.Struct({
  taskId: TaskId,
});
export type BotLookAroundStartFindingInput = typeof BotLookAroundStartFindingInput.Type;

export const BotLookAroundStartFindingResult = Schema.Struct({
  threadId: ThreadId,
  worktreePath: Schema.NullOr(Schema.String),
});
export type BotLookAroundStartFindingResult = typeof BotLookAroundStartFindingResult.Type;

export const Bot = Schema.Struct({
  agent: TaskAgent,
  /** Absent from older servers, which always keep the memory. */
  memoryMode: Schema.optional(BotMemoryMode),
  /** Missing or null draws `defaultBotAppearance` for older bots and servers. */
  appearance: Schema.optional(Schema.NullOr(BotAppearance)),
  /** Read-only Look-around sweep config and last-run summary. Absent from older servers. */
  lookAround: Schema.optional(Schema.NullOr(BotLookAroundState)),
  threadId: ThreadId,
  projectId: ProjectId,
  allowedProjectIds: Schema.Array(ProjectId),
  latestTaskRun: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      status: Schema.String,
      /** When the run ended; absent from older servers and while it runs. */
      completedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
    }),
  ),
  /**
   * Threads of the active runs of tasks started from the bot's chat, by the bot itself or
   * by any agent; their approvals and questions show as the bot's. Absent from older servers.
   */
  activeTaskRunThreadIds: Schema.optional(Schema.Array(ThreadId)),
  /**
   * Whether the bot's chat has tasks, the ones its tasks menu lists (`threadTasks`), so the
   * sidebar can offer that menu once no run counts show. Absent from older servers.
   */
  chatHasTasks: Schema.optional(Schema.Boolean),
});
export type Bot = typeof Bot.Type;

export const BotWriteInput = Schema.Struct({
  id: TaskAgentId,
  threadId: Schema.optional(ThreadId),
  projectId: ProjectId,
  allowedProjectIds: Schema.Array(ProjectId),
  name: TrimmedNonEmptyString,
  config: TaskAgentConfig,
  /** Omitted preserves the saved style. Null clears it back to `defaultBotAppearance`. */
  appearance: Schema.optional(Schema.NullOr(BotAppearance)),
  /** Omitted keeps the saved mode; a new bot starts with "cue". */
  memoryMode: Schema.optional(BotMemoryMode),
});
export type BotWriteInput = typeof BotWriteInput.Type;

/** The bot_create and bot_update tools' settings; the model fields work as agent_create's. */
const BotToolFields = {
  projectId: Schema.optional(ProjectId),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  modelAlias: Schema.optional(TrimmedNonEmptyString),
  role: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  appearance: Schema.optional(Schema.NullOr(BotAppearance)),
  memoryMode: Schema.optional(BotMemoryMode),
};

export const BotCreateInput = Schema.Struct({
  id: Schema.optional(TaskAgentId),
  name: TrimmedNonEmptyString,
  instructions: TrimmedNonEmptyString,
  ...BotToolFields,
});
export type BotCreateInput = typeof BotCreateInput.Type;

export const BotUpdateInput = Schema.Struct({
  id: TaskAgentId,
  name: Schema.optional(TrimmedNonEmptyString),
  instructions: Schema.optional(TrimmedNonEmptyString),
  ...BotToolFields,
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotMemory = Schema.Struct({
  id: TrimmedNonEmptyString,
  agentId: TaskAgentId,
  projectId: Schema.NullOr(ProjectId),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
  source: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /**
   * Who wrote the current text. The bot cannot change or forget a user's entry. Missing
   * (older servers) means the bot's.
   */
  owner: Schema.optional(Schema.Literals(["user", "bot"])),
});
export type BotMemory = typeof BotMemory.Type;

/** The size limit of the memory a bot turn shows the model, in characters of its JSON. */
export const BOT_MEMORY_CONTEXT_BUDGET = 11998;

/** One memory as a bot turn shows it to the model. The budget counts this JSON. */
export const botMemoryForModel = (entry: BotMemory) => ({
  id: entry.id,
  owner: entry.owner ?? "bot",
  text: entry.text,
  updatedAt: entry.updatedAt,
});

// JSON never needs a raw "<", so escaping it keeps memory text from closing the block's tag.
export const botMemoryData = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

const memoryRank = (entry: BotMemory) => (entry.owner === "user" ? 0 : 1);

/**
 * The memories a bot turn sees: the user's, then the bot's, each newest first, and the ones
 * that fit the budget. A bot has one memory; an entry's `projectId` is no longer read. Server
 * and bot page both use it; an entry too large to fit is skipped, not the end of the selection.
 */
export function botMemoryContext(memories: ReadonlyArray<BotMemory>) {
  const entries = [...memories].sort(
    (a, b) =>
      memoryRank(a) - memoryRank(b) ||
      (a.updatedAt === b.updatedAt ? (a.id < b.id ? -1 : 1) : a.updatedAt < b.updatedAt ? 1 : -1),
  );
  const selected: Array<BotMemory> = [];
  // The opening bracket, then each entry with the comma or closing bracket after it.
  let size = 1;
  for (const entry of entries) {
    const added = botMemoryData(botMemoryForModel(entry)).length + 1;
    if (size + added > BOT_MEMORY_CONTEXT_BUDGET) continue;
    size += added;
    selected.push(entry);
  }
  return { entries, selected, used: selected.length === 0 ? 0 : size };
}
/** Suggested by a background task run; accepting writes `targetId` as an ordinary memory. */
export const BotMemoryProposal = Schema.Struct({
  ...BotMemory.fields,
  targetId: TrimmedNonEmptyString,
});
export type BotMemoryProposal = typeof BotMemoryProposal.Type;
export const BotMemoryWriteInput = Schema.Struct({
  agentId: TaskAgentId,
  id: TrimmedNonEmptyString,
  projectId: Schema.NullOr(ProjectId),
  text: BotMemory.fields.text,
  source: BotMemory.fields.source,
});
export type BotMemoryWriteInput = typeof BotMemoryWriteInput.Type;
/** The person's `@bot` message from `threadId`; the bot's reply comes back to that thread. */
export const BotMentionInput = Schema.Struct({
  agentId: TaskAgentId,
  threadId: ThreadId,
  messageId: MessageId,
  text: TrimmedNonEmptyString,
});
export type BotMentionInput = typeof BotMentionInput.Type;
export const BotMentionResult = Schema.Struct({
  /** False when the reply stays in the bot's chat, as for a chat the server has not created yet. */
  repliesHere: Schema.Boolean,
});
export type BotMentionResult = typeof BotMentionResult.Type;

export const ReleaseJobKind = Schema.Literals(["merge", "deploy"]);
export type ReleaseJobKind = typeof ReleaseJobKind.Type;

export const ReleaseJobStatus = Schema.Literals(["running", "succeeded", "failed"]);
export type ReleaseJobStatus = typeof ReleaseJobStatus.Type;

/** What a deploy really did, so a failed or skipped job never hides a build, push or install. */
export const ReleaseOutcome = Schema.Struct({
  build: Schema.Literals(["skipped", "succeeded", "failed"]),
  push: Schema.Literals(["skipped", "not_needed", "succeeded", "failed"]),
  app: Schema.Literals([
    "not_applicable",
    "needs_restart",
    "restarted",
    "restart_failed",
    "unverified",
  ]),
  installedSha: Schema.optional(Schema.NullOr(Schema.String)),
  runningSha: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ReleaseOutcome = typeof ReleaseOutcome.Type;

/** Who asked for a release; an automatic deploy skips builds that would not change anything. */
export const ReleaseTrigger = Schema.Literals(["manual", "auto"]);
export type ReleaseTrigger = typeof ReleaseTrigger.Type;

/** Independent background Merge or Deploy job running outside the coding thread. */
export const ReleaseJob = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  kind: ReleaseJobKind,
  status: ReleaseJobStatus,
  threadId: ThreadId,
  threadTitle: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  projectId: Schema.NullOr(ProjectId),
  projectTitle: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  branch: Schema.String.check(Schema.isMaxLength(160)),
  headSha: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  step: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  summary: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))),
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1200))),
  prUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  canRestart: Schema.optional(Schema.Boolean),
  /** 1-based place in the project's deploy queue while the job waits; absent once it runs. */
  queuePosition: Schema.optional(Schema.Number),
  outcome: Schema.optional(ReleaseOutcome),
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
});
export type ReleaseJob = typeof ReleaseJob.Type;

export const ReleaseStartInput = Schema.Struct({
  kind: ReleaseJobKind,
  threadId: ThreadId,
  command: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500)))),
  trigger: Schema.optional(ReleaseTrigger),
});
export type ReleaseStartInput = typeof ReleaseStartInput.Type;

export const ReleaseDismissInput = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type ReleaseDismissInput = typeof ReleaseDismissInput.Type;

export const ReleaseRestartInput = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
});
export type ReleaseRestartInput = typeof ReleaseRestartInput.Type;

export const ReleaseRestartResult = Schema.Struct({
  restarted: Schema.Boolean,
  detail: Schema.String,
});
export type ReleaseRestartResult = typeof ReleaseRestartResult.Type;

export const DeployStatusInput = Schema.Struct({
  threadId: ThreadId,
});
export type DeployStatusInput = typeof DeployStatusInput.Type;

export const DeployStatusResult = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  projectTitle: Schema.String,
  branch: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  lastDeployedSha: Schema.NullOr(Schema.String),
  undeployedCommits: Schema.Number,
  hasDeployScript: Schema.Boolean,
  isSelfApp: Schema.Boolean,
  autoDeploy: Schema.Boolean,
  autoRestartApp: Schema.Boolean,
});
export type DeployStatusResult = typeof DeployStatusResult.Type;

export const ProjectReleasePrefsInput = Schema.Struct({
  projectId: ProjectId,
  autoDeploy: Schema.optional(Schema.Boolean),
  autoRestartApp: Schema.optional(Schema.Boolean),
});
export type ProjectReleasePrefsInput = typeof ProjectReleasePrefsInput.Type;

export const ProjectReleasePrefsResult = Schema.Struct({
  projectId: ProjectId,
  autoDeploy: Schema.Boolean,
  autoRestartApp: Schema.Boolean,
});
export type ProjectReleasePrefsResult = typeof ProjectReleasePrefsResult.Type;

export const BOTS_RPC_NAMESPACE = "cue.bots.v1";
export const BOTS_RPC_METHODS = {
  list: `${BOTS_RPC_NAMESPACE}.list`,
  save: `${BOTS_RPC_NAMESPACE}.save`,
  remove: `${BOTS_RPC_NAMESPACE}.remove`,
  memory: `${BOTS_RPC_NAMESPACE}.memory`,
  remember: `${BOTS_RPC_NAMESPACE}.remember`,
  forget: `${BOTS_RPC_NAMESPACE}.forget`,
  proposals: `${BOTS_RPC_NAMESPACE}.proposals`,
  acceptProposal: `${BOTS_RPC_NAMESPACE}.acceptProposal`,
  rejectProposal: `${BOTS_RPC_NAMESPACE}.rejectProposal`,
  assign: `${BOTS_RPC_NAMESPACE}.assign`,
  extract: `${BOTS_RPC_NAMESPACE}.extract`,
  mention: `${BOTS_RPC_NAMESPACE}.mention`,
  startRelease: `${BOTS_RPC_NAMESPACE}.startRelease`,
  listReleases: `${BOTS_RPC_NAMESPACE}.listReleases`,
  dismissRelease: `${BOTS_RPC_NAMESPACE}.dismissRelease`,
  restartReleaseApp: `${BOTS_RPC_NAMESPACE}.restartReleaseApp`,
  subscribeReleases: `${BOTS_RPC_NAMESPACE}.subscribeReleases`,
  getDeployStatus: `${BOTS_RPC_NAMESPACE}.getDeployStatus`,
  setProjectReleasePrefs: `${BOTS_RPC_NAMESPACE}.setProjectReleasePrefs`,
  saveLookAround: `${BOTS_RPC_NAMESPACE}.saveLookAround`,
  runLookAround: `${BOTS_RPC_NAMESPACE}.runLookAround`,
  startFinding: `${BOTS_RPC_NAMESPACE}.startFinding`,
} as const;
const agentInput = Schema.Struct({ agentId: TaskAgentId });
const entryInput = Schema.Struct({ ...agentInput.fields, id: TrimmedNonEmptyString });
export const BotsRpcGroup = RpcGroup.make(
  Rpc.make(BOTS_RPC_METHODS.extract, {
    payload: Schema.Struct({ ...agentInput.fields, requestId: TrimmedNonEmptyString }),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.list, {
    payload: Schema.Struct({}),
    success: Schema.Array(Bot),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.save, { payload: BotWriteInput, success: Bot, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.remove, { payload: agentInput, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.memory, {
    payload: agentInput,
    success: Schema.Array(BotMemory),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.remember, {
    payload: BotMemoryWriteInput,
    success: BotMemory,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.forget, { payload: entryInput, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.proposals, {
    payload: agentInput,
    success: Schema.Array(BotMemoryProposal),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.acceptProposal, {
    payload: entryInput,
    success: BotMemory,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.rejectProposal, { payload: entryInput, error: TaskError }),
  Rpc.make(BOTS_RPC_METHODS.mention, {
    payload: BotMentionInput,
    success: BotMentionResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.assign, {
    payload: Schema.Struct({
      ...agentInput.fields,
      requestId: TrimmedNonEmptyString,
      title: TrimmedNonEmptyString,
      description: Schema.String,
    }),
    success: TaskResponse,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.startRelease, {
    payload: ReleaseStartInput,
    success: ReleaseJob,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.listReleases, {
    payload: Schema.Struct({}),
    success: Schema.Array(ReleaseJob),
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.dismissRelease, {
    payload: ReleaseDismissInput,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.restartReleaseApp, {
    payload: ReleaseRestartInput,
    success: ReleaseRestartResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.subscribeReleases, {
    payload: Schema.Struct({}),
    success: Schema.Array(ReleaseJob),
    error: TaskError,
    stream: true,
  }),
  Rpc.make(BOTS_RPC_METHODS.getDeployStatus, {
    payload: DeployStatusInput,
    success: DeployStatusResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.setProjectReleasePrefs, {
    payload: ProjectReleasePrefsInput,
    success: ProjectReleasePrefsResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.saveLookAround, {
    payload: BotLookAroundSaveInput,
    success: Bot,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.runLookAround, {
    payload: agentInput,
    success: BotLookAroundRunResult,
    error: TaskError,
  }),
  Rpc.make(BOTS_RPC_METHODS.startFinding, {
    payload: BotLookAroundStartFindingInput,
    success: BotLookAroundStartFindingResult,
    error: TaskError,
  }),
);
