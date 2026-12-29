import {
  BOT_T3_CHANNEL,
  BotAsker,
  BotGatewaySettings,
  type BotKind,
  BotToolPolicy,
} from "@t3tools/contracts/bots";
import {
  BotId,
  CommandId,
  MessageId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { TeamRelayError, TeamRelayIdentity } from "@t3tools/contracts/teamRelay";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { TEAM_RELAY_BOT_CHANNEL } from "../teamRelay/wakeProof.ts";
import { BOT_PERSONAL_SLACK_SEND_TOOL, BOT_PERSONAL_SLACK_TOOLS } from "./toolPolicy.ts";
import { isBrainPath } from "./BotWorkspace.ts";

export type LiveTruSphereIdentityResult =
  | { readonly status: "verified"; readonly identity: TeamRelayIdentity }
  | { readonly status: "disconnected" | "not-signed-in" | "unreachable" };

export type VerifiedOwnerDmFailure =
  | "account-mismatch"
  | "not-signed-in"
  | "disconnected"
  | "unreachable"
  | "unverifiable";

export type VerifiedOwnerDmStatus =
  | { readonly status: "verified"; readonly identity: TeamRelayIdentity }
  | { readonly status: VerifiedOwnerDmFailure };

const decodeTeamRelayIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const isTeamRelayError = Schema.is(TeamRelayError);

interface TurnTruSphereLookupMemo {
  relay: TeamRelay.TeamRelay["Service"] | undefined;
  result: LiveTruSphereIdentityResult | undefined;
}

const CurrentTurnTruSphereLookupMemo = Context.Reference<TurnTruSphereLookupMemo | null>(
  "t3/bots/BotThreads/CurrentTurnTruSphereLookupMemo",
  { defaultValue: () => null },
);

/** Deduplicates `teamrelay.whoami` lookups within one turn start without caching across turns. */
export const withTurnTruSphereLookupMemo = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, CurrentTurnTruSphereLookupMemo, {
    relay: undefined,
    result: undefined,
  });

export const isVerifiedOwnerDmAsker = (asker: BotAsker | undefined): boolean =>
  asker?.channel === TEAM_RELAY_BOT_CHANNEL && asker.verifiedOwnerDm === true;

export const stripVerifiedOwnerDm = (asker: BotAsker): BotAsker => {
  if (asker.verifiedOwnerDm !== true) return asker;
  const { verifiedOwnerDm: _dropped, ...rest } = asker;
  return rest;
};

// Resolve afresh per turn or tool call so account switches, sign-outs, renames and role changes apply immediately.
export const fetchLiveTruSphereIdentity = Effect.fnUntraced(function* (
  relay: Option.Option<TeamRelay.TeamRelay["Service"]>,
): Effect.fn.Return<LiveTruSphereIdentityResult> {
  if (Option.isNone(relay)) return { status: "disconnected" };
  const memo = yield* CurrentTurnTruSphereLookupMemo;
  if (memo !== null && memo.result !== undefined && memo.relay === relay.value) {
    return memo.result;
  }
  const result = yield* relay.value.call("teamrelay.whoami", []).pipe(
    Effect.flatMap(decodeTeamRelayIdentity),
    Effect.map((identity): LiveTruSphereIdentityResult => ({ status: "verified", identity })),
    Effect.timeout("2 seconds"),
    Effect.catch((error): Effect.Effect<LiveTruSphereIdentityResult> => {
      if (isTeamRelayError(error)) {
        if (error.reason === "not-configured" || error.reason === "disabled") {
          return Effect.succeed({ status: "disconnected" });
        }
        if (error.reason === "refused" && (error.status === 401 || error.status === 403)) {
          return Effect.succeed({ status: "not-signed-in" });
        }
      }
      return Effect.succeed({ status: "unreachable" });
    }),
  );
  if (memo !== null) {
    memo.relay = relay.value;
    memo.result = result;
  }
  return result;
});

export const verifyOwnerDmIdentity = (
  asker: BotAsker,
  lookup: LiveTruSphereIdentityResult,
): VerifiedOwnerDmStatus => {
  if (asker.id.trim() === "") return { status: "unverifiable" };
  if (lookup.status !== "verified") return { status: lookup.status };
  const livePersonId = lookup.identity.personId.trim();
  if (livePersonId === "") return { status: "unverifiable" };
  if (livePersonId !== asker.id) return { status: "account-mismatch" };
  return { status: "verified", identity: lookup.identity };
};

/** Whoever drives T3 Code's own UI: the environment's owner, on any of their paired devices. */
export const T3_OWNER_ASKER: BotAsker = {
  channel: BOT_T3_CHANNEL,
  id: "owner",
  displayName: "T3 Code user",
};

// Routines use T3_OWNER_ASKER. A relay person id alone cannot prove ownership, especially
// on a thread that belonged to a team bot before a change of kind.
export const canRunUnfenced = (kind: BotKind, asker: BotAsker | undefined) =>
  kind === "personal" &&
  ((asker?.channel === BOT_T3_CHANNEL && asker.id === T3_OWNER_ASKER.id) ||
    (asker?.channel === TEAM_RELAY_BOT_CHANNEL && asker.verifiedOwnerDm === true));

/**
 * Like `canRunUnfenced`, but requires a direct request from the owner rather than a scheduled
 * routine or proactive check (`AUTOMATED_OWNER_ASKER`).
 */
export const isDirectPersonalOwnerTurn = (kind: BotKind, asker: BotAsker | undefined) =>
  canRunUnfenced(kind, asker) && asker?.automated !== true;

/**
 * Whether the owner started the chain this asker stands for: the owner in T3 Code, the owner's
 * verified relay DM, or a bot-channel asker the server marked as sent from such a turn by one of
 * the owner's personal bots. A routine or proactive check acts as the owner but was not asked by
 * them. Every mark here is set by the server; nothing a message says can set one.
 */
export const ownerStarted = (asker: BotAsker) =>
  asker.automated !== true &&
  ((asker.channel === BOT_T3_CHANNEL && asker.id === T3_OWNER_ASKER.id) ||
    (asker.channel === TEAM_RELAY_BOT_CHANNEL && asker.verifiedOwnerDm === true) ||
    (asker.channel === BOT_CHANNEL && asker.ownerRooted === true));

/**
 * Routines run as the owner and spend the owner's budget, so only a chain the owner started may
 * change a personal bot's routines directly. Anyone else's turn proposes them instead.
 */
export const mayChangeRoutines = (kind: BotKind, asker: BotAsker) =>
  kind === "personal" && ownerStarted(asker);

/** The routine and proactive askers: the owner's rights, marked as not asked by the owner. */
export const AUTOMATED_OWNER_ASKER: BotAsker = { ...T3_OWNER_ASKER, automated: true };

/**
 * Whether a turn gets its owner's MCP gateway (Settings → MCP servers) by default. Those servers
 * act with the owner's own credentials, so: a chain the owner started, or a routine or proactive
 * check of the owner's bot. Anyone else, such as a stranger over Messaging, gets them only when the
 * owner shares them through the bot's `ownerGateway.shareWithOthers`.
 */
export const ownerGatewayTurn = (asker: BotAsker) =>
  ownerStarted(asker) ||
  (asker.automated === true && asker.channel === BOT_T3_CHANNEL && asker.id === T3_OWNER_ASKER.id);

type MessageSource = Pick<
  OrchestrationV2ConversationMessage,
  "creationSource" | "senderThreadId" | "linkedSender" | "scheduledTaskId"
>;

/** Messages that originated from another agent or linked peer, rather than the owner's own UI. */
export const isExternalOrigin = (source: MessageSource) =>
  source.creationSource === "mcp" ||
  source.senderThreadId !== undefined ||
  source.linkedSender !== undefined;

export const isExternalMessage = (source: MessageSource) =>
  isExternalOrigin(source) || source.scheduledTaskId !== undefined;

export const UNFENCED_BOT_REFUSAL =
  "This provider cannot limit the bot's tools. Only the owner of a personal bot can use it. For team bots or other askers, choose a provider that enforces tool permissions.";

/** The channel one bot (or an agent's thread) uses to wake another bot through `t3_bot_message`. */
export const BOT_CHANNEL = "bot";
export const MAX_BOT_HOPS = 3;

/**
 * Proactive checks run in their own conversation channel, so they never become the owner's main
 * chat (the newest `t3` conversation); findings reach that chat through `t3_bot_message_owner`.
 */
export const BOT_PROACTIVE_CHANNEL = "proactive";

/**
 * A bot-channel asker's id: who sent it, the thread its reply goes back to, and how many bot hops
 * deep the chain is. Kept in the id so routing needs no extra column.
 */
export const formatBotAskerId = (sender: string, hop: number, replyThreadId?: ThreadId): string =>
  `${sender}${replyThreadId === undefined ? "" : `|reply=${replyThreadId}`}#hop=${hop}`;

/** The hop count and reply route a turn's asker carries; hop 0 for anyone not on the bot channel. */
export const parseBotAskerRoute = (
  asker: Pick<BotAsker, "channel" | "id">,
): { readonly hop: number; readonly replyThreadId?: ThreadId } => {
  if (asker.channel !== BOT_CHANNEL) return { hop: 0 };
  const match = /^(.*)#hop=(\d+)$/su.exec(asker.id);
  if (match === null) return { hop: 1 };
  const hop = Number.parseInt(match[2]!, 10);
  const head = match[1]!;
  const replyAt = head.lastIndexOf("|reply=");
  const reply = replyAt === -1 ? "" : head.slice(replyAt + "|reply=".length);
  return reply === "" ? { hop } : { hop, replyThreadId: ThreadId.make(reply) };
};

/** The one TruSphere gateway server an enrolled bot attaches, by this name (mcp-gateway.md §8). */
const TRUSPHERE_GATEWAY_SERVER = "trusphere-gateway";

export interface BotThreadPolicy {
  readonly botId: BotId;
  readonly name: string;
  readonly kind: BotKind;
  readonly enabled: boolean;
  readonly toolPolicy: BotToolPolicy;
  readonly instructions: string;
  readonly rulesRev: number;
  readonly runtimeMode: RuntimeMode;
  readonly gateway?: BotGatewaySettings;
  /**
   * The gateway is TruSphere's, enrolled without setup: its tools are allowed by default (TruSphere
   * enforces each one), and when it can't be reached the turn runs without them.
   */
  readonly gatewayManaged?: boolean;
  /** The bot's own brain folder, when its threads run there rather than in a project. */
  readonly brainPath?: string;
  /** True for interactive owner chats in The Hub UI (not routines, proactive checks, or external channels). */
  readonly ownerChat?: boolean;
}

export class BotThreadsReadError extends Schema.TaggedError<BotThreadsReadError>()(
  "BotThreadsReadError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to read the bot behind thread ${this.threadId}.`;
  }
}

export class BotAnswerRefusedError extends Schema.TaggedError<BotAnswerRefusedError>()(
  "BotAnswerRefusedError",
  { threadId: ThreadId, requestId: RuntimeRequestId },
) {
  override get message(): string {
    return "Only the person who asked this bot can answer this request, from where they asked.";
  }
}

/**
 * The earlier run a turn nobody typed continues: a link the run or its message names, else the
 * newest run whose background work is still going. Undefined when nothing says.
 */
export const continuedRunId = (input: {
  readonly run: Pick<
    OrchestrationV2Run,
    "restartContinuationOfRunId" | "manualContinuationOfRunId" | "usageLimitContinuationOfRunId"
  >;
  readonly message?: Pick<
    OrchestrationV2ConversationMessage,
    "delegatedCompletion" | "notification"
  >;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">>;
  readonly inheritedBackgroundRunIds: ReadonlyArray<RunId>;
}): RunId | undefined => {
  const linked =
    input.run.restartContinuationOfRunId ??
    input.run.manualContinuationOfRunId ??
    input.run.usageLimitContinuationOfRunId ??
    input.message?.delegatedCompletion?.parentRunId ??
    input.message?.notification?.sourceRunId;
  if (linked !== undefined) return linked;
  const background = new Set(input.inheritedBackgroundRunIds);
  return input.runs
    .filter((run) => background.has(run.id))
    .toSorted((left, right) => right.ordinal - left.ordinal)[0]?.id;
};

/**
 * What orchestration needs to know about bot threads: the policy a turn runs under, and whether an
 * answer to an approval came from the turn's asker. BotService owns the records, except that a
 * turn nobody typed is recorded here as its continued work's asker's.
 */
export class BotThreads extends Context.Service<
  BotThreads,
  {
    readonly forThread: (
      threadId: ThreadId,
    ) => Effect.Effect<BotThreadPolicy | undefined, BotThreadsReadError>;
    readonly askerForRequest: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<BotAsker, BotThreadsReadError>;
    /** Who asked for the turn this message started; a message typed into the thread is its owner's. */
    readonly askerForMessage: (
      threadId: ThreadId,
      messageId: MessageId,
    ) => Effect.Effect<BotAsker, BotThreadsReadError>;
    /** The asker's signed message that woke this turn, when its channel signs. */
    readonly wakeProofForMessage: (
      threadId: ThreadId,
      messageId: MessageId,
    ) => Effect.Effect<string | undefined, BotThreadsReadError>;
    /**
     * Records who a turn nobody typed acts for: the asker of the message it continues, or the
     * thread's latest asker when that is unknown. Its token and its approvals both read this.
     */
    readonly recordContinuation: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly continuesMessageId?: MessageId;
      readonly source?: MessageSource;
    }) => Effect.Effect<void, BotThreadsReadError>;
    /**
     * Lets this one command's answer to the request through; the caller has verified the asker.
     * Scoped to the command so a grant left by a failed dispatch lets no other answer through.
     */
    readonly grantAnswer: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      commandId: CommandId,
    ) => Effect.Effect<void>;
    /** An answer from T3 Code's own UI counts only when the turn was asked there. */
    readonly grantT3Answer: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      commandId: CommandId,
    ) => Effect.Effect<void, BotAnswerRefusedError | BotThreadsReadError>;
    /** Drops a grant its command no longer needs, taken or not. */
    readonly revokeAnswer: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      commandId: CommandId,
    ) => Effect.Effect<void>;
    /**
     * Takes the grant for an answer to a bot thread's request; other threads pass. True when the
     * thread is a bot's, so the caller can narrow the answer.
     */
    readonly authorizeAnswer: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
      commandId: CommandId,
    ) => Effect.Effect<boolean, BotAnswerRefusedError | BotThreadsReadError>;
  }
>()("t3/bots/BotThreads") {}

interface BotThreadsInternals {
  readonly configureTeamRelay: (
    relay: Option.Option<TeamRelay.TeamRelay["Service"]>,
  ) => Effect.Effect<void>;
  readonly storedAskerForMessage: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<BotAsker, BotThreadsReadError>;
}

// Stored off the service object so `Layer.mock(BotThreads)` proxies never throw on unknown keys.
const botThreadsInternals = new WeakMap<BotThreads["Service"], BotThreadsInternals>();

/** Binds the host's live TeamRelay option to a real BotThreads instance for central revalidation. */
export const configureTeamRelay = (
  service: BotThreads["Service"],
  relay: Option.Option<TeamRelay.TeamRelay["Service"]>,
): Effect.Effect<void> =>
  botThreadsInternals.get(service)?.configureTeamRelay(relay) ?? Effect.void;

/** Reads the raw stored asker without live Messaging revalidation; falls back to `askerForMessage` for mocks. */
export const readStoredAskerForMessage = (
  service: BotThreads["Service"],
  threadId: ThreadId,
  messageId: MessageId,
): Effect.Effect<BotAsker, BotThreadsReadError> => {
  const internal = botThreadsInternals.get(service);
  return internal !== undefined
    ? internal.storedAskerForMessage(threadId, messageId)
    : service.askerForMessage(threadId, messageId);
};

interface BotPolicyRow {
  readonly channel: string;
  readonly conversation_key: string;
  readonly bot_id: string;
  readonly name: string | null;
  readonly kind: BotKind | null;
  readonly enabled: number | null;
  readonly tool_policy_json: string | null;
  readonly instructions: string | null;
  readonly rules_rev: number | null;
  readonly runtime_mode: string | null;
  readonly gateway_json: string | null;
  readonly workspace_strategy_json: string | null;
  readonly tsg_client_id: string | null;
  readonly tsg_mcp_url: string | null;
  readonly tsg_token_url: string | null;
  readonly tsg_subject_token_type: string | null;
  readonly tsg_owner_email: string | null;
}

/**
 * What a bot may actually use. Local MCP servers are for Personal bots only: a Team bot acts for
 * other people, so it reaches org systems through its gateway alone (mcp-gateway.md §8).
 */
const effectiveToolPolicy = (
  stored: BotToolPolicy,
  kind: BotKind,
  managedGateway: boolean,
  ownerChat: boolean,
): BotToolPolicy => ({
  mcpServers: kind === "personal" ? stored.mcpServers : [],
  allow: [
    ...stored.allow,
    ...(managedGateway ? [`mcp__${TRUSPHERE_GATEWAY_SERVER}__*`] : []),
    // Only the owner's interactive chat can answer a provider question card.
    ...(ownerChat ? ["AskUserQuestion"] : []),
  ],
  deny: [
    ...stored.deny,
    ...(kind !== "personal"
      ? [...BOT_PERSONAL_SLACK_TOOLS]
      : !ownerChat
        ? [BOT_PERSONAL_SLACK_SEND_TOOL]
        : []),
  ],
  ...(kind === "personal" && stored.ownerGateway !== undefined
    ? { ownerGateway: stored.ownerGateway }
    : {}),
  ...(kind === "personal" && stored.configureTruHub !== undefined
    ? { configureTruHub: stored.configureTruHub }
    : {}),
});

const managedGatewayOf = (row: BotPolicyRow): BotGatewaySettings | undefined =>
  row.gateway_json !== null ||
  row.tsg_client_id === null ||
  row.tsg_mcp_url === null ||
  row.tsg_token_url === null ||
  row.tsg_subject_token_type === null
    ? undefined
    : {
        name: TRUSPHERE_GATEWAY_SERVER,
        mcpUrl: row.tsg_mcp_url,
        tokenUrl: row.tsg_token_url,
        clientId: row.tsg_client_id,
        subjectTokenType: row.tsg_subject_token_type,
        // TruSphere mints a per-turn gateway token only for `resource` = the bot's endpoint.
        extraParams: [{ name: "resource", value: row.tsg_mcp_url }],
        ...(row.tsg_owner_email === null ? {} : { ownerEmail: row.tsg_owner_email }),
      };

const NOTHING_ALLOWED: BotToolPolicy = { mcpServers: [], allow: [], deny: [] };

const decodeRuntimeMode = Schema.decodeUnknownEffect(RuntimeMode);

const decodeToolPolicy = Schema.decodeUnknownEffect(Schema.fromJsonString(BotToolPolicy));
const decodeAsker = Schema.decodeUnknownEffect(Schema.fromJsonString(BotAsker));
const encodeAsker = Schema.encodeSync(Schema.fromJsonString(BotAsker));
const decodeGateway = Schema.decodeUnknownEffect(Schema.fromJsonString(BotGatewaySettings));
const decodeWorkspaceStrategy = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ThreadLaunchWorkspaceStrategy),
);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const buildRelay = yield* Effect.serviceOption(TeamRelay.TeamRelay);
  let configuredRelay: Option.Option<Option.Option<TeamRelay.TeamRelay["Service"]>> = Option.isSome(
    buildRelay,
  )
    ? Option.some(buildRelay)
    : Option.none();
  const configureTeamRelay = (relay: Option.Option<TeamRelay.TeamRelay["Service"]>) =>
    Effect.sync(() => {
      if (Option.isNone(configuredRelay) || Option.isSome(relay)) {
        configuredRelay = Option.some(relay);
      }
    });
  const revalidateAsker = Effect.fnUntraced(function* (
    asker: BotAsker,
  ): Effect.fn.Return<BotAsker> {
    if (!isVerifiedOwnerDmAsker(asker)) return asker;
    if (asker.id.trim() === "") return stripVerifiedOwnerDm(asker);
    const callRelay = yield* Effect.serviceOption(TeamRelay.TeamRelay);
    const activeRelay = Option.isSome(callRelay) ? Option.some(callRelay) : configuredRelay;
    if (Option.isNone(activeRelay)) return asker;
    const lookup = yield* fetchLiveTruSphereIdentity(activeRelay.value);
    const verified = verifyOwnerDmIdentity(asker, lookup);
    return verified.status === "verified" ? asker : stripVerifiedOwnerDm(asker);
  });
  const brainPathOf = (workspaceStrategyJson: string | null) => {
    if (workspaceStrategyJson === null) return undefined;
    if (Option.isNone(serverConfig) || Option.isNone(pathService)) return undefined;
    const strategy = Option.getOrUndefined(decodeWorkspaceStrategy(workspaceStrategyJson));
    return strategy?.type === "existing_worktree" &&
      isBrainPath(strategy.worktreePath, serverConfig.value.baseDir, pathService.value)
      ? strategy.worktreePath
      : undefined;
  };
  const grants = yield* Ref.make(new Set<string>());
  const grantKey = (threadId: ThreadId, requestId: RuntimeRequestId, commandId: CommandId) =>
    `${threadId}\n${requestId}\n${commandId}`;

  const forThread: BotThreads["Service"]["forThread"] = Effect.fn("BotThreads.forThread")(
    function* (threadId) {
      const rows = yield* sql<BotPolicyRow>`
        SELECT bot_conversation.bot_id, bot_conversation.channel, bot_conversation.conversation_key,
          bot.name, bot.kind, bot.enabled, bot.tool_policy_json,
          bot.instructions, bot.rules_rev, bot.runtime_mode, bot.gateway_json,
          bot.workspace_strategy_json, tsg.client_id AS tsg_client_id, tsg.mcp_url AS tsg_mcp_url,
          tsg.token_url AS tsg_token_url, tsg.subject_token_type AS tsg_subject_token_type,
          tsg.owner_email AS tsg_owner_email
        FROM bot_conversation LEFT JOIN bot ON bot.bot_id = bot_conversation.bot_id
          LEFT JOIN trusphere_gateway_client tsg ON tsg.id = 1
        WHERE bot_conversation.thread_id = ${threadId}
      `.pipe(NodeSqliteClient.readOnly);
      const row = rows[0];
      if (row === undefined) return undefined;
      const brainPath = brainPathOf(row.workspace_strategy_json);
      const kind = row.kind ?? "personal";
      const managed = managedGatewayOf(row);
      const ownerChat =
        row.channel === BOT_T3_CHANNEL && !row.conversation_key.startsWith("routine:");
      // A deleted bot's threads stay bot threads that can no longer run.
      return {
        botId: BotId.make(row.bot_id),
        name: row.name ?? "",
        kind,
        enabled: row.enabled === 1,
        ownerChat,
        toolPolicy:
          row.tool_policy_json === null
            ? NOTHING_ALLOWED
            : effectiveToolPolicy(
                yield* decodeToolPolicy(row.tool_policy_json),
                kind,
                managed !== undefined,
                ownerChat,
              ),
        instructions: row.instructions ?? "",
        rulesRev: row.rules_rev ?? 0,
        runtimeMode:
          row.runtime_mode === null
            ? ("approval-required" as const)
            : yield* decodeRuntimeMode(row.runtime_mode),
        ...(row.gateway_json === null ? {} : { gateway: yield* decodeGateway(row.gateway_json) }),
        ...(managed === undefined ? {} : { gateway: managed, gatewayManaged: true }),
        ...(brainPath === undefined ? {} : { brainPath }),
      };
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new BotThreadsReadError({ threadId, cause }))),
  );

  const storedAskerForMessage = Effect.fn("BotThreads.storedAskerForMessage")(
    function* (threadId: ThreadId, messageId: MessageId) {
      const rows = yield* sql<{ readonly asker_json: string }>`
        SELECT asker_json FROM bot_turn WHERE message_id = ${messageId} AND thread_id = ${threadId}
      `.pipe(NodeSqliteClient.readOnly);
      // A message typed into the thread itself, rather than a wake, came from its owner.
      return rows[0] === undefined ? T3_OWNER_ASKER : yield* decodeAsker(rows[0].asker_json);
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new BotThreadsReadError({ threadId, cause }))),
  );

  const askerForMessage: BotThreads["Service"]["askerForMessage"] = Effect.fn(
    "BotThreads.askerForMessage",
  )(function* (threadId, messageId) {
    const stored = yield* storedAskerForMessage(threadId, messageId);
    return yield* revalidateAsker(stored);
  });

  const wakeProofForMessage: BotThreads["Service"]["wakeProofForMessage"] = (threadId, messageId) =>
    sql<{ readonly wake_proof: string | null }>`
      SELECT wake_proof FROM bot_turn WHERE message_id = ${messageId} AND thread_id = ${threadId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.wake_proof ?? undefined),
      Effect.mapError((cause) => new BotThreadsReadError({ threadId, cause })),
      Effect.withSpan("BotThreads.wakeProofForMessage"),
    );

  const askerForRequest: BotThreads["Service"]["askerForRequest"] = Effect.fn(
    "BotThreads.askerForRequest",
  )(
    function* (threadId, requestId) {
      const context = yield* projections.getRuntimeResponseContext(threadId, requestId);
      const runId = context.node?.runId ?? null;
      if (runId === null) return T3_OWNER_ASKER;
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
      const messageId = runs[0]?.userMessageId;
      if (messageId === undefined) return T3_OWNER_ASKER;
      return yield* askerForMessage(threadId, messageId);
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new BotThreadsReadError({ threadId, cause }))),
  );

  /** The thread's latest asker, for a continued turn whose source is unknown. */
  const latestAsker = (threadId: ThreadId) =>
    sql<{ readonly asker_json: string }>`
      SELECT asker_json FROM bot_turn WHERE thread_id = ${threadId}
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap((rows) =>
        rows[0] === undefined ? Effect.succeed(T3_OWNER_ASKER) : decodeAsker(rows[0].asker_json),
      ),
      Effect.mapError((cause) => new BotThreadsReadError({ threadId, cause })),
    );

  const latestWakeProof = (threadId: ThreadId) =>
    sql<{ readonly wake_proof: string | null }>`
      SELECT wake_proof FROM bot_turn WHERE thread_id = ${threadId}
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.wake_proof ?? undefined),
      Effect.mapError((cause) => new BotThreadsReadError({ threadId, cause })),
    );

  const recordContinuation: BotThreads["Service"]["recordContinuation"] = Effect.fn(
    "BotThreads.recordContinuation",
  )(function* ({ threadId, messageId, continuesMessageId, source }) {
    const policy = yield* forThread(threadId);
    if (policy === undefined) return;
    // A new agent request cannot borrow the last asker's identity or gateway proof.
    // Explicit bot replies and delegated tasks already have a row and keep it below.
    let asker: BotAsker;
    let proof: string | undefined;
    if (source !== undefined && isExternalOrigin(source)) {
      asker = {
        channel: "agent",
        id: source.senderThreadId ?? messageId,
        displayName: "Another agent",
      };
    } else if (source !== undefined && source.scheduledTaskId !== undefined) {
      asker = AUTOMATED_OWNER_ASKER;
    } else if (continuesMessageId !== undefined) {
      asker = yield* storedAskerForMessage(threadId, continuesMessageId);
      proof = yield* wakeProofForMessage(threadId, continuesMessageId);
    } else {
      asker = yield* latestAsker(threadId);
      proof = yield* latestWakeProof(threadId);
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    // A retried start keeps the asker it was first given.
    yield* sql`
      INSERT OR IGNORE INTO bot_turn
        (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
      VALUES (${messageId}, ${policy.botId}, ${threadId}, ${encodeAsker(asker)}, ${proof ?? null},
        ${now})
    `.pipe(Effect.mapError((cause) => new BotThreadsReadError({ threadId, cause })));
  });

  const grantAnswer: BotThreads["Service"]["grantAnswer"] = (threadId, requestId, commandId) =>
    Ref.update(grants, (current) => new Set(current).add(grantKey(threadId, requestId, commandId)));

  const revokeAnswer: BotThreads["Service"]["revokeAnswer"] = (threadId, requestId, commandId) =>
    Ref.update(grants, (current) => {
      const key = grantKey(threadId, requestId, commandId);
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });

  const grantT3Answer: BotThreads["Service"]["grantT3Answer"] = Effect.fn(
    "BotThreads.grantT3Answer",
  )(function* (threadId, requestId, commandId) {
    if ((yield* forThread(threadId)) === undefined) return;
    const asker = yield* askerForRequest(threadId, requestId);
    if (asker.channel !== BOT_T3_CHANNEL) {
      return yield* new BotAnswerRefusedError({ threadId, requestId });
    }
    yield* grantAnswer(threadId, requestId, commandId);
  });

  const authorizeAnswer: BotThreads["Service"]["authorizeAnswer"] = Effect.fn(
    "BotThreads.authorizeAnswer",
  )(function* (threadId, requestId, commandId) {
    if ((yield* forThread(threadId)) === undefined) return false;
    const key = grantKey(threadId, requestId, commandId);
    const granted = yield* Ref.modify(grants, (current) => {
      if (!current.has(key)) return [false, current];
      const next = new Set(current);
      next.delete(key);
      return [true, next];
    });
    if (!granted) return yield* new BotAnswerRefusedError({ threadId, requestId });
    return true;
  });

  const service = BotThreads.of({
    forThread,
    askerForRequest,
    askerForMessage,
    wakeProofForMessage,
    recordContinuation,
    grantAnswer,
    grantT3Answer,
    revokeAnswer,
    authorizeAnswer,
  });
  botThreadsInternals.set(service, { configureTeamRelay, storedAskerForMessage });
  return service;
});

export const layer = Layer.effect(BotThreads, make);

/**
 * The one instance the server shares: answer grants live in it, so orchestration, BotService and
 * the transports must all get this same layer object, which memoizes to one service.
 */
export const layerWithProjections = layer.pipe(Layer.provide(ProjectionStore.layer));
