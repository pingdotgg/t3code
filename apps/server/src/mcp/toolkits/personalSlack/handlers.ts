import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

import { BOT_T3_CHANNEL } from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TeamRelayIdentity } from "@t3tools/contracts/teamRelay";
import { SignedHttpError } from "@t3tools/extension-api";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SignedHttpClient from "../../../signedHttp/SignedHttpClient.ts";
import * as TeamRelay from "../../../teamRelay/TeamRelay.ts";
import { markPersonalSlackThread } from "../../../teamRelay/personalSlackTaint.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  PersonalSlackToolkit,
  SLACK_UNTRUSTED_DATA_NOTICE,
  SlackConversationSchema,
  SlackMessageSchema,
  SlackSearchMatchSchema,
} from "./tools.ts";

const PERSONAL_SLACK_BASE = "/api/v1/connectors/personal/slack";
const REQUIRED_READ_SCOPES = [
  "im:read",
  "im:history",
  "mpim:read",
  "mpim:history",
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
] as const;

const PeopleMap = Schema.Record(Schema.String, Schema.String);

const ConversationListResponse = Schema.Struct({
  conversations: Schema.Array(SlackConversationSchema),
  people: PeopleMap,
  nextCursor: Schema.NullOr(Schema.String),
});

const MessagesResponse = Schema.Struct({
  conversation: SlackConversationSchema,
  messages: Schema.Array(SlackMessageSchema),
  people: PeopleMap,
  hasMore: Schema.Boolean,
  nextCursor: Schema.NullOr(Schema.String),
});

const SearchResponse = Schema.Struct({
  matches: Schema.Array(SlackSearchMatchSchema),
  people: PeopleMap,
  total: Schema.Number,
  nextPage: Schema.NullOr(Schema.Number),
});

const SentMessageResponse = Schema.Struct({
  channelId: Schema.String,
  ts: Schema.String,
});

const fail = (message: string, code: OrchestratorMcpFailure["code"] = "orchestration_error") =>
  new OrchestratorMcpFailure({ code, message });

const denied = fail(
  "Personal Slack is only available inside the owner's private chat or routine thread with their own enabled personal bot.",
  "capability_denied",
);

const unavailable = fail(
  "Personal Slack is unavailable right now. Check Settings → Messaging and Settings → Integrations → Slack.",
  "orchestration_error",
);

const TRUSPHERE_ERROR_MESSAGES = new Map<string, string>([
  [
    "SLACK_NOT_CONNECTED",
    "Personal Slack is not connected. Ask the owner to connect Slack in Settings → Integrations → Slack.",
  ],
  [
    "SLACK_TOKEN_REVOKED",
    "The owner's Slack connection was revoked in Slack. Ask them to reconnect in Settings → Integrations → Slack.",
  ],
  [
    "SLACK_IDENTITY_UNLINKED",
    "The owner has no linked Slack account in TruSphere. Ask them to link Slack in TruSphere first.",
  ],
  [
    "SLACK_IDENTITY_MISMATCH",
    "The owner's linked Slack account changed in TruSphere. Ask them to reconnect in Settings → Integrations → Slack.",
  ],
  [
    "SLACK_SCOPES_MISMATCH",
    "The owner's Slack connection has outdated permissions. Ask them to reconnect in Settings → Integrations → Slack.",
  ],
  [
    "SLACK_SCOPE_INSUFFICIENT",
    "This Slack connection does not have permission for that operation. Ask the owner to reconnect Slack in Settings → Integrations → Slack.",
  ],
  [
    "SLACK_CONVERSATION_NOT_FOUND",
    "No such Slack conversation, or the owner is not a member. Call slack_list_conversations to find valid channel IDs.",
  ],
  [
    "SLACK_THREAD_NOT_FOUND",
    "No Slack thread matched that threadTs. Call slack_read_history to get the parent message's ts.",
  ],
  [
    "SLACK_RATE_LIMITED",
    "Slack is rate-limiting requests right now. Wait a minute before trying again.",
  ],
  [
    "RATE_LIMITED",
    "Too many Slack requests in the last minute. Wait a minute before trying again.",
  ],
  [
    "SLACK_ROUTINE_OFF",
    "Slack reading is off for this bot's routines. Ask the owner to enable routine Slack access for this bot in Settings → Integrations → Slack.",
  ],
  [
    "SLACK_SEND_NEEDS_OWNER",
    "A routine can never send Slack messages. Draft the reply for the owner instead so they can ask you to send it in a live chat.",
  ],
  [
    "SLACK_ALREADY_SENT",
    "This idempotencyKey was already used or its outcome is unknown. Check the conversation in Slack before sending again.",
  ],
  [
    "VALIDATION_ERROR",
    "Invalid Slack request parameters. Check the channelId, timestamp format, or query and try again.",
  ],
  ["AUDIT_UNAVAILABLE", "TruSphere could not record the Slack audit entry. Try again shortly."],
]);

const isSignedHttpError = Schema.is(SignedHttpError);
const textEncoder = new TextEncoder();

const mapRemoteFailure = (error: unknown): OrchestratorMcpFailure => {
  if (isSignedHttpError(error)) {
    const mapped = error.code ? TRUSPHERE_ERROR_MESSAGES.get(error.code) : undefined;
    if (mapped) {
      const code: OrchestratorMcpFailure["code"] =
        error.code === "SLACK_RATE_LIMITED" || error.code === "RATE_LIMITED"
          ? "rate_limited"
          : error.code === "VALIDATION_ERROR"
            ? "invalid_request"
            : error.code === "SLACK_ROUTINE_OFF" ||
                error.code === "SLACK_SEND_NEEDS_OWNER" ||
                error.code === "SLACK_SCOPE_INSUFFICIENT"
              ? "capability_denied"
              : "orchestration_error";
      return fail(mapped, code);
    }
    if (error.status === 404) {
      return fail(
        "Personal Slack is not enabled for this account on TruSphere (HTTP 404). Check Settings → Integrations → Slack.",
        "capability_denied",
      );
    }
    if (error.reason === "sign-in-required" || error.reason === "not-configured") {
      return fail(
        "TruSphere sign-in is required before accessing Slack. Ask the owner to reconnect TruSphere in Settings → Messaging.",
        "capability_denied",
      );
    }
  }
  return unavailable;
};

const privateOwnerBot = Effect.fn("PersonalSlack.privateOwnerBot")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  expectedTrigger: "live" | "routine",
) {
  const rows = yield* sql<{
    readonly bot_id: string;
    readonly conversation_key: string;
  }>`
    SELECT b.bot_id, c.conversation_key
    FROM bot_conversation c
    JOIN bot b ON b.bot_id = c.bot_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      AND json_valid(t.payload_json)
      AND json_extract(t.payload_json, '$.lineage.rootThreadId') = t.thread_id
      AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
      AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NULL
      AND json_extract(t.payload_json, '$.forkedFrom') IS NULL
      AND json_extract(t.payload_json, '$.guestShare') IS NULL
      AND c.thread_id = ${threadId}
      AND b.kind = 'personal'
      AND b.enabled = 1
      AND b.owner = 'owner'
      AND c.channel = ${BOT_T3_CHANNEL}
      AND c.conversation_key != 'behaviour:proactive'
      AND json_extract(c.asker_json, '$.channel') = ${BOT_T3_CHANNEL}
      AND json_extract(c.asker_json, '$.id') = ${BotThreads.T3_OWNER_ASKER.id}
      AND NOT EXISTS (SELECT 1 FROM team_relay_bot_share WHERE thread_id = c.thread_id)
      AND NOT EXISTS (SELECT 1 FROM team_relay_bot_thread WHERE thread_id = c.thread_id)
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(
      () => [] as ReadonlyArray<{ readonly bot_id: string; readonly conversation_key: string }>,
    ),
  );
  const row = rows[0];
  if (!row) return undefined;
  const isRoutineKey = row.conversation_key.startsWith("routine:");
  if (expectedTrigger === "routine" && !isRoutineKey) return undefined;
  if (expectedTrigger === "live" && isRoutineKey) return undefined;
  return row.bot_id;
});

const verify = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = scope.thread;
  if (!scope.bots || !scope.capabilities.has("bot") || !caller || caller.subagent) {
    return yield* denied;
  }
  const { threadId } = caller;
  const relay = yield* TeamRelay.TeamRelay;
  const identity = yield* relay
    .call("teamrelay.whoami", [])
    .pipe(
      Effect.timeout("2 seconds"),
      Effect.flatMap(Schema.decodeUnknownEffect(TeamRelayIdentity)),
    );
  if (!identity.personId.trim() || !identity.email.trim()) return yield* denied;

  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId);
  if (
    !shell ||
    shell.providerInstanceId !== caller.providerInstanceId ||
    shell.deletedAt !== null ||
    shell.archivedAt !== null ||
    shell.forkedFrom != null ||
    shell.lineage.rootThreadId !== threadId ||
    shell.lineage.parentThreadId !== null ||
    shell.lineage.relationshipToParent !== null ||
    !shell.activeRunId
  ) {
    return yield* denied;
  }
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runIds: [shell.activeRunId],
  });
  const run = runs.find((entry) => entry.id === shell.activeRunId);
  if (
    !run ||
    (run.providerInstanceId !== undefined && run.providerInstanceId !== caller.providerInstanceId)
  ) {
    return yield* denied;
  }
  const bots = yield* BotThreads.BotThreads;
  const asker = yield* bots.askerForMessage(threadId, run.userMessageId);
  if (
    asker.channel !== BOT_T3_CHANNEL ||
    asker.id !== BotThreads.T3_OWNER_ASKER.id ||
    asker.guest === true ||
    asker.operator === true
  ) {
    return yield* denied;
  }
  const trigger: "live" | "routine" = asker.automated === true ? "routine" : "live";
  const botId = yield* privateOwnerBot(yield* SqlClient.SqlClient, threadId, trigger);
  if (!botId) return yield* denied;
  return {
    threadId,
    botId,
    trigger,
    personId: identity.personId,
    email: identity.email,
    runId: run.id,
    messageId: run.userMessageId,
  };
}).pipe(Effect.mapError(() => denied));

type VerifiedTurn = Effect.Success<typeof verify>;

const recheck = Effect.fn("PersonalSlack.recheck")(function* (before: VerifiedTurn) {
  const after = yield* verify;
  if (
    before.threadId !== after.threadId ||
    before.botId !== after.botId ||
    before.trigger !== after.trigger ||
    before.personId !== after.personId ||
    before.email !== after.email ||
    before.runId !== after.runId ||
    before.messageId !== after.messageId
  ) {
    return yield* denied;
  }
});

const botEnvelope = (before: VerifiedTurn, input: unknown) => ({
  bot: { id: before.botId, kind: "personal" as const },
  trigger: before.trigger,
  threadShared: false as const,
  input,
});

const checkStatus = Effect.fn("PersonalSlack.status")(function* () {
  const before = yield* verify;
  const relay = yield* TeamRelay.TeamRelay;
  const result = yield* relay
    .personalSlack({ action: "status" })
    .pipe(Effect.mapError(() => unavailable));
  yield* recheck(before);
  if (!("connected" in result)) return yield* unavailable;
  const scopes = result.scopes ?? [];
  const routineBotIds = result.routineBotIds ?? [];
  const canRead =
    result.connected &&
    (scopes.length === 0 || REQUIRED_READ_SCOPES.every((scope) => scopes.includes(scope)));
  const canSearch = result.connected && scopes.includes("search:read");
  const canSendLive =
    result.connected && before.trigger === "live" && scopes.includes("chat:write");
  const routineAccessEnabled = result.connected && routineBotIds.includes(before.botId);
  const note = !result.connected
    ? "Ask the owner to connect Slack in Settings → Integrations → Slack."
    : before.trigger === "routine" && !routineAccessEnabled
      ? "Slack is connected, but routine access is off for this bot. Ask the owner to enable it in Settings → Integrations → Slack."
      : undefined;
  return {
    connected: result.connected,
    slackUserId: result.slackUserId,
    slackTeamId: result.slackTeamId,
    canRead,
    canSearch,
    canSendLive,
    routineAccessEnabled,
    trigger: before.trigger,
    ...(note === undefined ? {} : { note }),
  };
});

const postRead = Effect.fn("PersonalSlack.read")(function* <A>(
  suffix: "/conversations" | "/history" | "/replies" | "/search",
  schema: Schema.Decoder<A>,
  input: unknown,
) {
  const before = yield* verify;
  const sql = yield* SqlClient.SqlClient;
  // Taint BEFORE contacting TruSphere so a concurrent guest-share request cannot race ahead.
  yield* markPersonalSlackThread(sql, before.threadId).pipe(Effect.mapError(() => unavailable));
  const client = yield* SignedHttpClient.SignedHttpClient;
  const { data } = yield* client
    .json(
      {
        method: "POST",
        path: `${PERSONAL_SLACK_BASE}${suffix}`,
        json: botEnvelope(before, input),
      },
      Schema.Struct({ success: Schema.Literal(true), data: schema }),
    )
    .pipe(Effect.mapError(mapRemoteFailure));
  yield* recheck(before);
  return { ...data, untrustedDataNotice: SLACK_UNTRUSTED_DATA_NOTICE };
});

const sendApprovalState = (
  before: VerifiedTurn,
  input: {
    readonly channelId: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly idempotencyKey: string;
  },
) =>
  bytesToHex(
    sha256(
      textEncoder.encode(
        JSON.stringify([
          before.botId,
          before.runId,
          input.channelId,
          input.threadTs ?? null,
          input.text,
          input.idempotencyKey,
        ]),
      ),
    ),
  );

const sendApprovalMessage = (input: {
  readonly channelId: string;
  readonly text: string;
  readonly threadTs?: string;
}) => {
  const target =
    input.threadTs === undefined
      ? `Slack conversation ${input.channelId}`
      : `Slack thread ${input.threadTs} in ${input.channelId}`;
  const preview = input.text.length > 400 ? `${input.text.slice(0, 400)}…` : input.text;
  return `Send this Slack message as you to ${target}?\n\n${preview}`;
};

const sendMessage = Effect.fn("PersonalSlack.send")(function* (input: {
  readonly channelId: string;
  readonly text: string;
  readonly threadTs?: string;
  readonly idempotencyKey: string;
}) {
  const before = yield* verify;
  if (before.trigger !== "live") {
    return yield* fail(
      "A routine can never send Slack messages. Draft the reply for the owner instead so they can ask you to send it in a live chat.",
      "capability_denied",
    );
  }
  const approval = yield* McpClientInput.askApproval({
    key: "personal-slack-send",
    state: sendApprovalState(before, input),
    message: sendApprovalMessage(input),
  });
  if (approval === "asked") {
    // McpHttpServer replaces this with the elicitation request to the owner.
    return yield* fail(
      "Waiting for the owner to confirm sending this Slack message.",
      "capability_denied",
    );
  }
  if (approval === "unavailable") {
    return yield* fail(
      "This chat client cannot show a confirmation prompt before sending a Slack message. Draft the reply for the owner to send in Slack, or use a client that supports approvals.",
      "capability_denied",
    );
  }
  if (approval !== "accepted") {
    return yield* fail(
      "The owner declined sending this Slack message. Do not retry unless they ask again.",
      "capability_denied",
    );
  }
  yield* recheck(before);
  const sql = yield* SqlClient.SqlClient;
  yield* markPersonalSlackThread(sql, before.threadId).pipe(Effect.mapError(() => unavailable));
  const client = yield* SignedHttpClient.SignedHttpClient;
  const { data } = yield* client
    .json(
      {
        method: "POST",
        path: `${PERSONAL_SLACK_BASE}/messages`,
        json: botEnvelope(before, input),
      },
      Schema.Struct({ success: Schema.Literal(true), data: SentMessageResponse }),
    )
    .pipe(Effect.mapError(mapRemoteFailure));
  yield* recheck(before);
  return data;
});

export const layer = McpToolAccess.toLayer(PersonalSlackToolkit, {
  slack_get_status: McpToolAccess.actsAsCaller(() => checkStatus()),
  slack_list_conversations: McpToolAccess.actsAsCaller((params) =>
    postRead("/conversations", ConversationListResponse, params),
  ),
  slack_read_history: McpToolAccess.actsAsCaller((params) =>
    postRead("/history", MessagesResponse, params),
  ),
  slack_read_replies: McpToolAccess.actsAsCaller((params) =>
    postRead("/replies", MessagesResponse, params),
  ),
  slack_search_messages: McpToolAccess.actsAsCaller((params) => {
    if (!params.query && !params.mentionsMe) {
      return Effect.fail(
        fail(
          "Provide `query`, `mentionsMe: true`, or both when calling slack_search_messages.",
          "invalid_request",
        ),
      );
    }
    return postRead("/search", SearchResponse, params);
  }),
  slack_send_message: McpToolAccess.actsAsCaller((params) => sendMessage(params)),
});
