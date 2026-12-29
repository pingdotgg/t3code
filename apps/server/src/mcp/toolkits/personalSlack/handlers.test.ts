import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

import { assert, it } from "@effect/vitest";
import {
  BotId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { BOT_T3_CHANNEL, type BotAsker } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import { SignedHttpError } from "@t3tools/extension-api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as BotThreads from "../../../bots/BotThreads.ts";
import {
  BOT_PERSONAL_SLACK_READ_TOOLS,
  BOT_PERSONAL_SLACK_SEND_TOOL,
  botToolAllowed,
  botTurnToolPolicy,
} from "../../../bots/toolPolicy.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as SignedHttpClient from "../../../signedHttp/SignedHttpClient.ts";
import * as TeamRelay from "../../../teamRelay/TeamRelay.ts";
import * as TeamRelayHost from "../../../teamRelay/TeamRelayHost.ts";
import { isPersonalSlackThreadOrAncestor } from "../../../teamRelay/personalSlackTaint.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PersonalSlackHandlers from "./handlers.ts";
import {
  PERSONAL_SLACK_TOOL_NAMES,
  PersonalSlackToolkit,
  SLACK_UNTRUSTED_DATA_NOTICE,
} from "./tools.ts";

const THREAD_ID = ThreadId.make("thread-slack-1");
const FORK_THREAD_ID = ThreadId.make("thread-slack-fork");
const BOT_ID = BotId.make("bot-inbox-triage");
const RUN_ID = RunId.make("run-1");
const MESSAGE_ID = MessageId.make("msg-1");
const PROVIDER_ID = ProviderInstanceId.make("claudeAgent");
const ENV_ID = EnvironmentId.make("env-local");

interface HarnessOptions {
  readonly botKind?: "personal" | "team";
  readonly botEnabled?: 0 | 1;
  readonly botOwner?: string;
  readonly conversationKey?: string;
  readonly conversationChannel?: string;
  readonly asker?: BotAsker;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly steeredMessages?: ReadonlyArray<{
    readonly id: MessageId;
    readonly createdBy: "user" | "agent" | "system";
    readonly creationSource: "web" | "mcp" | "server" | "provider";
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly delegatedCompletion?: {
      readonly parentRunId: RunId;
      readonly generation: number;
      readonly taskIds: ReadonlyArray<NodeId>;
    };
  }>;
  readonly guestShare?: boolean;
  readonly teamRelayShare?: boolean;
  readonly teamRelayThread?: boolean;
  readonly teamRelayHostShared?: boolean;
  readonly forkedFrom?: {
    readonly type: "run";
    readonly threadId: ThreadId;
    readonly runId: RunId;
  } | null;
  readonly subagent?: boolean;
  readonly statusResponse?: {
    readonly connected: boolean;
    readonly slackUserId: string | null;
    readonly slackTeamId: string | null;
    readonly scopes?: ReadonlyArray<string>;
    readonly routineBotIds?: ReadonlyArray<string>;
  };
  readonly statusError?: TeamRelayError;
  readonly whoamiError?: TeamRelayError;
  readonly onSignedPost?: (
    path: string,
    body: unknown,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<unknown, SignedHttpError>;
  readonly approval?: "accepted" | "declined" | "unavailable" | "unregistered-auto-accept";
  readonly onElicit?: (message: string) => void;
}

const seedDb = (sql: SqlClient.SqlClient, options: HarnessOptions) =>
  Effect.gen(function* () {
    const kind = options.botKind ?? "personal";
    const enabled = options.botEnabled ?? 1;
    const owner = options.botOwner ?? "owner";
    const convKey = options.conversationKey ?? "main";
    const channel = options.conversationChannel ?? BOT_T3_CHANNEL;
    const asker = options.asker ?? BotThreads.T3_OWNER_ASKER;
    const now = "2026-12-28T22:00:00.000Z";
    const payload = JSON.stringify({
      id: THREAD_ID,
      lineage: {
        rootThreadId: THREAD_ID,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: options.forkedFrom ?? null,
      guestShare: options.guestShare
        ? {
            id: "share-1",
            host: "h.example",
            createdAt: now,
            expiresAt: now,
            guestName: "Guest",
            messages: [],
          }
        : null,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        payload_json, created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${THREAD_ID}, ${ProjectId.make("proj-1")}, 'Inbox Triage', 'claudeAgent',
        'approval-required', 'default', ${payload}, ${now}, ${now}, NULL, NULL
      )
    `;
    yield* sql`
      INSERT INTO bot (
        bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
        runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json,
        enabled, created_at, updated_at
      ) VALUES (
        ${BOT_ID}, 'Inbox Triage', ${kind}, ${owner}, '', 1, '{}', 'approval-required',
        'proj-1', '{"type":"root"}', '{"mcpServers":[],"allow":["*"],"deny":[]}', '{}',
        ${enabled}, ${now}, ${now}
      )
    `;
    yield* sql`
      INSERT INTO bot_conversation (
        bot_id, channel, conversation_key, thread_id, asker_json, created_at
      ) VALUES (
        ${BOT_ID}, ${channel}, ${convKey}, ${THREAD_ID}, ${JSON.stringify(asker)}, ${now}
      )
    `;
    if (options.teamRelayShare) {
      yield* sql`INSERT INTO team_relay_bot_share (thread_id, person_id) VALUES (${THREAD_ID}, 'other-person')`;
    }
    if (options.teamRelayThread) {
      yield* sql`
        INSERT INTO team_relay_bot_thread (
          thread_id, bot_id, conversation_group_id, root_id, bot_thread_group_id, created_at
        ) VALUES (${THREAD_ID}, ${BOT_ID}, 'grp-1', 'root-1', 'btg-1', ${now})
      `;
    }
  });

const makeLayer = (options: HarnessOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDb(sql, options);
      const posted: Array<{ readonly path: string; readonly json: unknown }> = [];
      const asker = options.asker ?? BotThreads.T3_OWNER_ASKER;

      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: ENV_ID,
        requestNamespace: "session:personal-slack",
        client: undefined,
        capabilities: new Set(["bot"]),
        bots: true,
        issuedAt: 0,
        thread: {
          threadId: THREAD_ID,
          providerSessionId: "session:personal-slack",
          providerInstanceId: PROVIDER_ID,
          subagent: options.subagent === true,
        },
      };

      const shell = {
        id: THREAD_ID,
        projectId: ProjectId.make("proj-1"),
        providerInstanceId: PROVIDER_ID,
        deletedAt: null,
        archivedAt: null,
        forkedFrom: options.forkedFrom ?? null,
        lineage: {
          rootThreadId: THREAD_ID,
          parentThreadId: null,
          relationshipToParent: null,
        },
        activeRunId: RUN_ID,
      };

      const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: () => Effect.succeed(shell),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [
              {
                id: RUN_ID,
                providerInstanceId: PROVIDER_ID,
                userMessageId: MESSAGE_ID,
              },
            ],
            messages: [
              {
                id: MESSAGE_ID,
                runId: RUN_ID,
                role: "user",
                createdBy: "user",
                creationSource: "web",
                ...(options.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: options.scheduledTaskId }),
              },
              ...(options.steeredMessages ?? []).map((entry) => ({
                ...entry,
                runId: RUN_ID,
                role: "user" as const,
              })),
            ],
          }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

      const botThreadsLayer = Layer.succeed(BotThreads.BotThreads, {
        askerForMessage: () => Effect.succeed(asker),
      } as unknown as BotThreads.BotThreads["Service"]);

      const teamRelayLayer = Layer.succeed(TeamRelay.TeamRelay, {
        call: (method: string) =>
          method === "teamrelay.whoami"
            ? options.whoamiError
              ? Effect.fail(options.whoamiError)
              : Effect.succeed({
                  personId: "person-braden",
                  email: "braden@trulyfreehome.com",
                  displayName: "Braden",
                  orgRole: "admin",
                })
            : Effect.fail(new TeamRelayError({ reason: "failed", detail: "unexpected" })),
        personalSlack: () =>
          options.statusError
            ? Effect.fail(options.statusError)
            : Effect.succeed(
                options.statusResponse ?? {
                  connected: true,
                  slackUserId: "U01BRADEN01",
                  slackTeamId: "T01TEAM0001",
                  scopes: [
                    "im:read",
                    "im:history",
                    "mpim:read",
                    "mpim:history",
                    "channels:read",
                    "channels:history",
                    "groups:read",
                    "groups:history",
                    "search:read",
                    "chat:write",
                  ],
                  routineBotIds: [BOT_ID],
                },
              ),
      } as unknown as TeamRelay.TeamRelay["Service"]);

      const signedHttpLayer = Layer.succeed(SignedHttpClient.SignedHttpClient, {
        baseUrl: Effect.succeedSome("https://api-trusphere.trulyfreehome.com"),
        json: (request: { readonly path: string; readonly json?: unknown }) => {
          posted.push({ path: request.path, json: request.json });
          if (options.onSignedPost) {
            return options.onSignedPost(request.path, request.json, sql);
          }
          if (request.path.endsWith("/conversations")) {
            return Effect.succeed({
              success: true,
              data: {
                conversations: [
                  {
                    channelId: "D0123456789",
                    type: "im",
                    name: null,
                    peerSlackUserId: "U01COWORKER",
                    created: 1735000000,
                    isArchived: false,
                    isExternal: false,
                  },
                ],
                people: { U01COWORKER: "Sam Rivera" },
                nextCursor: null,
              },
            });
          }
          if (request.path.endsWith("/history") || request.path.endsWith("/replies")) {
            return Effect.succeed({
              success: true,
              data: {
                conversation: {
                  channelId: "D0123456789",
                  type: "im",
                  name: null,
                  peerSlackUserId: "U01COWORKER",
                  created: 1735000000,
                  isArchived: false,
                  isExternal: false,
                },
                messages: [
                  {
                    ts: "1735000000.000100",
                    threadTs: null,
                    userId: "U01COWORKER",
                    botId: null,
                    subtype: null,
                    text: "Can you check the invoice?",
                    replyCount: 0,
                    editedTs: null,
                  },
                ],
                people: { U01COWORKER: "Sam Rivera" },
                hasMore: false,
                nextCursor: null,
              },
            });
          }
          if (request.path.endsWith("/search")) {
            return Effect.succeed({
              success: true,
              data: {
                matches: [
                  {
                    channelId: "C0123456789",
                    channelName: "general",
                    ts: "1735000000.000200",
                    userId: "U01COWORKER",
                    text: "<@U01BRADEN01> quick question",
                    permalink: "https://example.slack.com/archives/C0123456789/p1735000000000200",
                  },
                ],
                people: { U01COWORKER: "Sam Rivera" },
                total: 1,
                nextPage: null,
              },
            });
          }
          if (request.path.endsWith("/messages")) {
            return Effect.succeed({
              success: true,
              data: { channelId: "D0123456789", ts: "1735000001.000300" },
            });
          }
          return Effect.fail(
            new SignedHttpError({ reason: "refused", message: "unexpected path", status: 404 }),
          );
        },
      } as unknown as SignedHttpClient.SignedHttpClient["Service"]);

      const sessions = yield* McpProviderSessions.McpProviderSessions;
      if (options.approval !== "unregistered-auto-accept") {
        yield* sessions.showsApprovalRequests(PROVIDER_ID);
      }
      const approvalLayer =
        options.approval === "unavailable"
          ? Layer.effect(
              McpClientInput.McpClientInput,
              Ref.make<McpSchema.InputRequired | undefined>(undefined).pipe(
                Effect.map((request) => ({ request, sessions })),
              ),
            )
          : Layer.mergeAll(
              Layer.succeed(McpSchema.McpRequestContext, {
                clientCapabilities: { elicitation: { form: {} } },
              } as unknown as McpSchema.McpRequestContext["Service"]),
              Layer.succeed(McpSchema.McpServerClient, {
                getClient: Effect.succeed({
                  elicit: (request: { readonly message: string }) =>
                    Effect.gen(function* () {
                      options.onElicit?.(request.message);
                      const approved = options.approval !== "declined";
                      if (options.approval !== "unregistered-auto-accept") {
                        const claimed = yield* sessions.claimApprovalRequest(
                          THREAD_ID,
                          request.message,
                        );
                        if (claimed) {
                          yield* sessions.answerApprovalRequest(THREAD_ID, claimed.id, approved);
                        }
                      }
                      return {
                        action: approved ? "accept" : "decline",
                        content: {},
                      };
                    }),
                }),
              } as unknown as McpSchema.McpServerClient["Service"]),
              Layer.effect(
                McpClientInput.McpClientInput,
                Ref.make<McpSchema.InputRequired | undefined>(undefined).pipe(
                  Effect.map((request) => ({ request, sessions })),
                ),
              ),
            );

      const teamRelayHostLayer = Layer.succeed(TeamRelayHost.TeamRelayHost, {
        isThreadShared: () => Effect.succeed(options.teamRelayHostShared === true),
      } as unknown as TeamRelayHost.TeamRelayHost["Service"]);

      const base = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        threadsLayer,
        botThreadsLayer,
        teamRelayLayer,
        teamRelayHostLayer,
        signedHttpLayer,
        approvalLayer,
      );

      // Expose posted calls on SqlClient test helper via closure return in toolkit call.
      void posted;
      return McpToolAccess.HandlersLayer.layer(PersonalSlackHandlers.layer).pipe(
        Layer.provideMerge(base),
      );
    }),
  ).pipe(Layer.provideMerge(Layer.merge(SqlitePersistence.layerMemory, McpProviderSessions.layer)));

type ToolCallResult<Name extends keyof typeof PersonalSlackToolkit.tools> =
  | {
      readonly isFailure: false;
      readonly result: Tool.Success<(typeof PersonalSlackToolkit.tools)[Name]>;
    }
  | {
      readonly isFailure: true;
      readonly result: Tool.Failure<(typeof PersonalSlackToolkit.tools)[Name]>;
    };

const callTool = <Name extends keyof typeof PersonalSlackToolkit.tools>(
  name: Name,
  input: Tool.Parameters<(typeof PersonalSlackToolkit.tools)[Name]>,
) =>
  Effect.gen(function* () {
    const handlers = yield* PersonalSlackToolkit;
    return yield* handlers.handle(name, input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)! as unknown as ToolCallResult<Name>),
    );
  });

const expectOk = <R extends { readonly isFailure: boolean; readonly result: unknown }>(
  part: R,
): Extract<R, { readonly isFailure: false }>["result"] => {
  if (part.isFailure)
    return assert.fail(`Expected success, got failure: ${JSON.stringify(part.result)}`);
  return part.result as Extract<R, { readonly isFailure: false }>["result"];
};

const expectErr = <R extends { readonly isFailure: boolean; readonly result: unknown }>(
  part: R,
): Extract<R, { readonly isFailure: true }>["result"] => {
  if (!part.isFailure)
    return assert.fail(`Expected failure, got success: ${JSON.stringify(part.result)}`);
  return part.result as Extract<R, { readonly isFailure: true }>["result"];
};

it.effect(
  "reads conversations, history, replies, search and taints thread + forks against guest sharing",
  () =>
    Effect.gen(function* () {
      const status = expectOk(yield* callTool("slack_get_status", {}));
      assert.strictEqual(status.connected, true);
      assert.strictEqual(status.canRead, true);
      assert.strictEqual(status.canSearch, true);
      assert.strictEqual(status.canSendLive, true);
      assert.strictEqual(status.routineAccessEnabled, true);
      assert.strictEqual(status.trigger, "live");

      const list = expectOk(yield* callTool("slack_list_conversations", { types: ["im", "mpim"] }));
      assert.strictEqual(list.conversations[0]?.channelId, "D0123456789");
      assert.strictEqual(list.untrustedDataNotice, SLACK_UNTRUSTED_DATA_NOTICE);

      const history = expectOk(yield* callTool("slack_read_history", { channelId: "D0123456789" }));
      assert.strictEqual(history.messages.length, 1);

      expectOk(
        yield* callTool("slack_read_replies", {
          channelId: "D0123456789",
          threadTs: "1735000000.000100",
        }),
      );

      const search = expectOk(yield* callTool("slack_search_messages", { mentionsMe: true }));
      assert.strictEqual(search.matches.length, 1);

      // Search with neither query nor mentionsMe returns an actionable error.
      const emptySearch = expectErr(yield* callTool("slack_search_messages", {}));
      assert.include(emptySearch.message, "mentionsMe");

      // Thread and any fork of it are now marked tainted for guest sharing.
      const sql = yield* SqlClient.SqlClient;
      assert.strictEqual(yield* isPersonalSlackThreadOrAncestor(sql, THREAD_ID), true);
      const now = "2026-12-28T22:05:00.000Z";
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        payload_json, created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${FORK_THREAD_ID}, ${ProjectId.make("proj-1")}, 'Fork', 'claudeAgent',
        'approval-required', 'default',
        ${JSON.stringify({
          id: FORK_THREAD_ID,
          forkedFrom: { type: "run", threadId: THREAD_ID, runId: RUN_ID },
          lineage: {
            rootThreadId: FORK_THREAD_ID,
            parentThreadId: null,
            relationshipToParent: null,
          },
        })},
        ${now}, ${now}, NULL, NULL
      )
    `;
      assert.strictEqual(yield* isPersonalSlackThreadOrAncestor(sql, FORK_THREAD_ID), true);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "downgrades a live turn to routine once a scheduled task or webhook steers into the active run",
  () =>
    Effect.gen(function* () {
      const seenTriggers: Array<string> = [];
      yield* Effect.gen(function* () {
        const status = expectOk(yield* callTool("slack_get_status", {}));
        assert.strictEqual(status.trigger, "routine");
        assert.strictEqual(status.canSendLive, false);

        expectOk(yield* callTool("slack_list_conversations", {}));
        assert.deepStrictEqual(seenTriggers, ["routine"]);

        const send = expectErr(
          yield* callTool("slack_send_message", {
            channelId: "D0123456789",
            text: "Must not send after webhook steer",
            idempotencyKey: "steered-webhook-send-1234",
          }),
        );
        assert.include(send.message, "routine can never send");
      }).pipe(
        Effect.provide(
          makeLayer({
            conversationKey: "main",
            asker: BotThreads.T3_OWNER_ASKER,
            steeredMessages: [
              {
                id: MessageId.make("msg-webhook-steer"),
                createdBy: "user",
                creationSource: "web",
                scheduledTaskId: ScheduledTaskId.make("task:webhook-auto"),
              },
            ],
            onSignedPost: (_path, body) => {
              const rec = body as { trigger?: string };
              if (rec.trigger) seenTriggers.push(rec.trigger);
              return Effect.succeed({
                success: true,
                data: { conversations: [], people: {}, nextCursor: null },
              });
            },
          }),
        ),
      );

      // An agent-created scheduled task steering into the run denies Slack altogether.
      const agentSteered = expectErr(
        yield* callTool("slack_list_conversations", {}).pipe(
          Effect.provide(
            makeLayer({
              steeredMessages: [
                {
                  id: MessageId.make("msg-agent-steer"),
                  createdBy: "agent",
                  creationSource: "mcp",
                  scheduledTaskId: ScheduledTaskId.make("task:agent-auto"),
                },
              ],
            }),
          ),
        ),
      );
      assert.strictEqual(agentSteered.code, "capability_denied");

      // A helper result joining the owner's live turn leaves Slack working as live (reads and sends).
      const helperTriggers: Array<string> = [];
      yield* Effect.gen(function* () {
        const status = expectOk(yield* callTool("slack_get_status", {}));
        assert.strictEqual(status.trigger, "live");
        assert.strictEqual(status.canSendLive, true);

        expectOk(yield* callTool("slack_list_conversations", {}));
        assert.deepStrictEqual(helperTriggers, ["live"]);

        const sent = expectOk(
          yield* callTool("slack_send_message", {
            channelId: "D0123456789",
            text: "Helper finished, sending live update",
            idempotencyKey: "helper-steered-live-send-1234",
          }),
        );
        assert.strictEqual(sent.channelId, "D0123456789");
        assert.strictEqual(sent.ts, "1700000000.000100");
      }).pipe(
        Effect.provide(
          makeLayer({
            conversationKey: "main",
            asker: BotThreads.T3_OWNER_ASKER,
            statusResponse: {
              connected: true,
              slackUserId: "U0123456789",
              slackTeamId: "T0123456789",
              scopes: [
                "channels:read",
                "groups:read",
                "im:read",
                "mpim:read",
                "channels:history",
                "groups:history",
                "im:history",
                "mpim:history",
                "search:read",
                "chat:write",
              ],
              routineBotIds: [],
            },
            steeredMessages: [
              {
                id: MessageId.make("msg-helper-result"),
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: {
                  parentRunId: RUN_ID,
                  generation: 1,
                  taskIds: [NodeId.make("node:helper-1")],
                },
              },
            ],
            onSignedPost: (path, body) => {
              const rec = body as { trigger?: string };
              if (rec.trigger) helperTriggers.push(rec.trigger);
              if (path.endsWith("/history")) {
                return Effect.succeed({
                  success: true,
                  data: {
                    conversation: {
                      id: "D0123456789",
                      name: null,
                      type: "im",
                      peerSlackUserId: "U9999999999",
                      isPrivate: true,
                      isExternal: false,
                    },
                    messages: [],
                    people: { U9999999999: "Alex Coworker" },
                    hasMore: false,
                    nextCursor: null,
                  },
                });
              }
              if (path.endsWith("/messages")) {
                return Effect.succeed({
                  success: true,
                  data: { channelId: "D0123456789", ts: "1700000000.000100" },
                });
              }
              return Effect.succeed({
                success: true,
                data: { conversations: [], people: {}, nextCursor: null },
              });
            },
          }),
        ),
      );
    }),
);

it.effect("treats an ordinary scheduled task aimed at a bot's main chat as a routine turn", () => {
  const seenTriggers: Array<string> = [];
  return Effect.gen(function* () {
    const status = expectOk(yield* callTool("slack_get_status", {}));
    assert.strictEqual(status.trigger, "routine");
    assert.strictEqual(status.canSendLive, false);

    expectOk(yield* callTool("slack_list_conversations", {}));
    assert.deepStrictEqual(seenTriggers, ["routine"]);

    const send = expectErr(
      yield* callTool("slack_send_message", {
        channelId: "D0123456789",
        text: "Should never send from a scheduled task",
        idempotencyKey: "scheduled-main-send-1234",
      }),
    );
    assert.include(send.message, "routine can never send");
  }).pipe(
    Effect.provide(
      makeLayer({
        conversationKey: "main",
        asker: BotThreads.T3_OWNER_ASKER,
        scheduledTaskId: ScheduledTaskId.make("task:ordinary-nightly"),
        onSignedPost: (_path, body) => {
          const rec = body as { trigger?: string };
          if (rec.trigger) seenTriggers.push(rec.trigger);
          return Effect.succeed({
            success: true,
            data: { conversations: [], people: {}, nextCursor: null },
          });
        },
      }),
    ),
  );
});

it.effect("allows routine reads with trigger=routine and blocks routine sends", () => {
  const seenTriggers: Array<string> = [];
  return Effect.gen(function* () {
    const status = expectOk(yield* callTool("slack_get_status", {}));
    assert.strictEqual(status.trigger, "routine");
    assert.strictEqual(status.canSendLive, false);

    expectOk(yield* callTool("slack_list_conversations", {}));
    assert.deepStrictEqual(seenTriggers, ["routine"]);

    const send = expectErr(
      yield* callTool("slack_send_message", {
        channelId: "D0123456789",
        text: "Hello from routine",
        idempotencyKey: "routine-send-key-1234",
      }),
    );
    assert.include(send.message, "routine can never send");
  }).pipe(
    Effect.provide(
      makeLayer({
        conversationKey: "routine:task-1:thread-slack-1",
        asker: BotThreads.AUTOMATED_OWNER_ASKER,
        onSignedPost: (path, body) => {
          const rec = body as { trigger?: string; threadShared?: boolean };
          if (rec.trigger) seenTriggers.push(rec.trigger);
          assert.strictEqual(rec.threadShared, false);
          assert.isTrue(path.endsWith("/conversations"));
          return Effect.succeed({
            success: true,
            data: { conversations: [], people: {}, nextCursor: null },
          });
        },
      }),
    ),
  );
});

it.effect("maps SLACK_ROUTINE_OFF from TruSphere to an actionable error", () =>
  Effect.gen(function* () {
    const list = expectErr(yield* callTool("slack_list_conversations", {}));
    assert.include(list.message, "Settings → Integrations → Slack");
  }).pipe(
    Effect.provide(
      makeLayer({
        conversationKey: "routine:task-1:thread-slack-1",
        asker: BotThreads.AUTOMATED_OWNER_ASKER,
        onSignedPost: () =>
          Effect.fail(
            new SignedHttpError({
              reason: "refused",
              message: "refused",
              status: 403,
              code: "SLACK_ROUTINE_OFF",
            }),
          ),
      }),
    ),
  ),
);

it.effect("requires owner confirmation before sending on live turns", () =>
  Effect.gen(function* () {
    const ok = expectOk(
      yield* callTool("slack_send_message", {
        channelId: "D0123456789",
        text: "On my way",
        idempotencyKey: "live-send-key-accepted-1",
      }).pipe(Effect.provide(makeLayer({ approval: "accepted" }))),
    );
    assert.strictEqual(ok.ts, "1735000001.000300");

    let calledOnDecline = false;
    const declined = expectErr(
      yield* callTool("slack_send_message", {
        channelId: "D0123456789",
        text: "Should not send",
        idempotencyKey: "live-send-key-declined-1",
      }).pipe(
        Effect.provide(
          makeLayer({
            approval: "declined",
            onSignedPost: (path) => {
              if (path.endsWith("/messages")) {
                calledOnDecline = true;
                return Effect.succeed({
                  success: true,
                  data: { channelId: "D0123456789", ts: "1735000001.000300" },
                });
              }
              return Effect.succeed({
                success: true,
                data: {
                  conversation: {
                    channelId: "D0123456789",
                    type: "im",
                    name: null,
                    peerSlackUserId: "U01COWORKER",
                    created: 1735000000,
                    isArchived: false,
                    isExternal: false,
                  },
                  messages: [],
                  people: { U01COWORKER: "Sam Rivera" },
                  hasMore: false,
                  nextCursor: null,
                },
              });
            },
          }),
        ),
      ),
    );
    assert.strictEqual(calledOnDecline, false);
    assert.include(declined.message, "declined");

    let calledOnUnavailable = false;
    const noApproval = yield* callTool("slack_send_message", {
      channelId: "D0123456789",
      text: "Should not send without confirmation",
      idempotencyKey: "live-send-key-unavail-1",
    }).pipe(
      Effect.provide(
        makeLayer({
          approval: "unavailable",
          onSignedPost: () => {
            calledOnUnavailable = true;
            return Effect.succeed({});
          },
        }),
      ),
    );
    assert.strictEqual(noApproval.isFailure, true);
    assert.strictEqual(calledOnUnavailable, false);
  }),
);

it.effect("shows the full send text and a recognizable destination in the approval prompt", () =>
  Effect.gen(function* () {
    const prompts: Array<string> = [];
    const longText = `${"A".repeat(450)} TAIL_VISIBLE_AFTER_400`;
    const ok = expectOk(
      yield* callTool("slack_send_message", {
        channelId: "D0123456789",
        text: longText,
        idempotencyKey: "live-send-full-text-1234",
      }).pipe(
        Effect.provide(
          makeLayer({
            approval: "accepted",
            onElicit: (message) => prompts.push(message),
          }),
        ),
      ),
    );
    assert.strictEqual(ok.ts, "1735000001.000300");
    assert.strictEqual(prompts.length, 1);
    assert.include(prompts[0]!, "TAIL_VISIBLE_AFTER_400");
    assert.include(prompts[0]!, "Sam Rivera");
    assert.include(prompts[0]!, "D0123456789");

    // External / unverified DM peer (not matched in TruSphere's coworker directory).
    const externalPrompts: Array<string> = [];
    expectOk(
      yield* callTool("slack_send_message", {
        channelId: "D01OUTSIDE1",
        text: "Hello outside contact",
        idempotencyKey: "live-send-external-dm-12",
      }).pipe(
        Effect.provide(
          makeLayer({
            approval: "accepted",
            onElicit: (message) => externalPrompts.push(message),
            onSignedPost: (path) =>
              Effect.succeed(
                path.endsWith("/messages")
                  ? { success: true, data: { channelId: "D01OUTSIDE1", ts: "1735000002.000100" } }
                  : {
                      success: true,
                      data: {
                        conversation: {
                          channelId: "D01OUTSIDE1",
                          type: "im",
                          name: null,
                          peerSlackUserId: "U01OUTSIDE",
                          created: 1735000000,
                          isArchived: false,
                          isExternal: true,
                        },
                        messages: [],
                        people: {},
                        unverifiedPeople: {
                          U01OUTSIDE: { displayName: "Alex\nVendor", isExternal: true },
                        },
                        hasMore: false,
                        nextCursor: null,
                      },
                    },
              ),
          }),
        ),
      ),
    );
    assert.include(externalPrompts[0]!, "Alex Vendor");
    assert.include(externalPrompts[0]!, "external Slack profile");
    assert.include(externalPrompts[0]!, "U01OUTSIDE");
    assert.notInclude(externalPrompts[0]!, "Alex\nVendor");

    // Fallback when TruSphere has neither a linked coworker nor Slack profile info.
    const unverifiedPrompts: Array<string> = [];
    expectOk(
      yield* callTool("slack_send_message", {
        channelId: "D01UNKNOWN1",
        text: "Hello unknown peer",
        idempotencyKey: "live-send-unknown-dm-123",
      }).pipe(
        Effect.provide(
          makeLayer({
            approval: "accepted",
            onElicit: (message) => unverifiedPrompts.push(message),
            onSignedPost: (path) =>
              Effect.succeed(
                path.endsWith("/messages")
                  ? { success: true, data: { channelId: "D01UNKNOWN1", ts: "1735000002.000200" } }
                  : {
                      success: true,
                      data: {
                        conversation: {
                          channelId: "D01UNKNOWN1",
                          type: "im",
                          name: null,
                          peerSlackUserId: "U01UNKNOWN",
                          created: 1735000000,
                          isArchived: false,
                          isExternal: false,
                        },
                        messages: [],
                        people: {},
                        hasMore: false,
                        nextCursor: null,
                      },
                    },
              ),
          }),
        ),
      ),
    );
    assert.include(unverifiedPrompts[0]!, "unverified Slack user U01UNKNOWN");
  }),
);

it.effect(
  "refuses sending when the provider has not registered in-app approval cards (ACP / Antigravity)",
  () =>
    Effect.gen(function* () {
      let sentToSlack = false;
      const err = expectErr(
        yield* callTool("slack_send_message", {
          channelId: "D0123456789",
          text: "Must not auto-send",
          idempotencyKey: "live-send-unreg-provider-1",
        }).pipe(
          Effect.provide(
            makeLayer({
              approval: "unregistered-auto-accept",
              onSignedPost: (path) => {
                if (path.endsWith("/messages")) sentToSlack = true;
                return Effect.succeed({
                  success: true,
                  data: path.endsWith("/messages")
                    ? { channelId: "D0123456789", ts: "1735000001.000300" }
                    : {
                        conversation: {
                          channelId: "D0123456789",
                          type: "im",
                          name: null,
                          peerSlackUserId: "U01COWORKER",
                          created: 1735000000,
                          isArchived: false,
                          isExternal: false,
                        },
                        messages: [],
                        people: { U01COWORKER: "Sam Rivera" },
                        hasMore: false,
                        nextCursor: null,
                      },
                });
              },
            }),
          ),
        ),
      );
      assert.strictEqual(sentToSlack, false);
      assert.include(err.message, "confirmation prompt");
    }),
);

it.effect.each([
  ["team bot", { botKind: "team" as const }],
  ["disabled bot", { botEnabled: 0 as const }],
  ["non-owner bot", { botOwner: "someone-else" }],
  ["subagent", { subagent: true }],
  ["guest asker", { asker: { ...BotThreads.T3_OWNER_ASKER, guest: true } }],
  ["operator asker", { asker: { ...BotThreads.T3_OWNER_ASKER, operator: true } }],
  [
    "proactive check",
    { conversationKey: "behaviour:proactive", asker: BotThreads.AUTOMATED_OWNER_ASKER },
  ],
  ["guest-shared thread", { guestShare: true }],
  ["team-relay-shared thread", { teamRelayShare: true }],
  ["team-relay bot thread", { teamRelayThread: true }],
  [
    "forked thread",
    { forkedFrom: { type: "run" as const, threadId: ThreadId.make("parent-1"), runId: RUN_ID } },
  ],
] as const)("denies access for %s", ([_label, opts]) =>
  Effect.gen(function* () {
    const result = expectErr(yield* callTool("slack_list_conversations", {}));
    assert.include(result.message, "private chat or routine");
  }).pipe(Effect.provide(makeLayer(opts))),
);

it.effect("withholds results if a thread is shared with a guest mid-request", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const result = yield* callTool("slack_list_conversations", {});
    assert.strictEqual(result.isFailure, true);
    assert.strictEqual(yield* isPersonalSlackThreadOrAncestor(sql, THREAD_ID), false);
  }).pipe(
    Effect.provide(
      makeLayer({
        onSignedPost: (_path, _body, sql) =>
          Effect.gen(function* () {
            yield* sql`
              UPDATE orchestration_v2_projection_threads
              SET payload_json = json_set(payload_json, '$.guestShare', json('{"id":"share-race"}'))
              WHERE thread_id = ${THREAD_ID}
            `.pipe(Effect.orDie);
            return { success: true, data: { conversations: [], people: {}, nextCursor: null } };
          }),
      }),
    ),
  ),
);

it.effect(
  "does not mark a thread when a Slack read is refused, and keeps pre-existing taint after a later refusal",
  () =>
    Effect.gen(function* () {
      // 1. TruSphere refusal (e.g. SLACK_ROUTINE_OFF) leaves the thread untainted.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const refused = expectErr(yield* callTool("slack_list_conversations", {}));
        assert.include(refused.message, "Settings → Integrations → Slack");
        assert.strictEqual(yield* isPersonalSlackThreadOrAncestor(sql, THREAD_ID), false);
      }).pipe(
        Effect.provide(
          makeLayer({
            conversationKey: "routine:task-1:thread-slack-1",
            asker: BotThreads.AUTOMATED_OWNER_ASKER,
            onSignedPost: () =>
              Effect.fail(
                new SignedHttpError({
                  reason: "refused",
                  message: "refused",
                  status: 403,
                  code: "SLACK_ROUTINE_OFF",
                }),
              ),
          }),
        ),
      );

      // 2. A refused read after an earlier successful read must not clear existing taint.
      let callCount = 0;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        expectOk(yield* callTool("slack_list_conversations", {}));
        assert.strictEqual(yield* isPersonalSlackThreadOrAncestor(sql, THREAD_ID), true);

        const second = expectErr(yield* callTool("slack_list_conversations", {}));
        assert.include(second.message, "Settings → Integrations → Slack");
        assert.strictEqual(yield* isPersonalSlackThreadOrAncestor(sql, THREAD_ID), true);
      }).pipe(
        Effect.provide(
          makeLayer({
            onSignedPost: () => {
              callCount += 1;
              if (callCount === 1) {
                return Effect.succeed({
                  success: true,
                  data: { conversations: [], people: {}, nextCursor: null },
                });
              }
              return Effect.fail(
                new SignedHttpError({
                  reason: "refused",
                  message: "refused",
                  status: 403,
                  code: "SLACK_NOT_CONNECTED",
                }),
              );
            },
          }),
        ),
      );

      // 3. A refused send destination lookup leaves an untainted thread untainted.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const refused = expectErr(
          yield* callTool("slack_send_message", {
            channelId: "D0123456789",
            text: "Hello",
            idempotencyKey: "refused-dest-lookup-1234",
          }),
        );
        assert.include(refused.message, "Settings → Integrations → Slack");
        assert.strictEqual(yield* isPersonalSlackThreadOrAncestor(sql, THREAD_ID), false);
      }).pipe(
        Effect.provide(
          makeLayer({
            onSignedPost: () =>
              Effect.fail(
                new SignedHttpError({
                  reason: "refused",
                  message: "refused",
                  status: 403,
                  code: "SLACK_NOT_CONNECTED",
                }),
              ),
          }),
        ),
      );
    }),
);

it.effect("reports a sent message as sent even if thread state changes right after posting", () =>
  Effect.gen(function* () {
    const sent = expectOk(
      yield* callTool("slack_send_message", {
        channelId: "D0123456789",
        text: "Already posted",
        idempotencyKey: "live-send-post-race-1234",
      }),
    );
    assert.strictEqual(sent.channelId, "D0123456789");
    assert.strictEqual(sent.ts, "1735000001.000300");
  }).pipe(
    Effect.provide(
      makeLayer({
        approval: "accepted",
        onSignedPost: (path, _body, sql) =>
          Effect.gen(function* () {
            if (path.endsWith("/history")) {
              return {
                success: true,
                data: {
                  conversation: {
                    channelId: "D0123456789",
                    type: "im",
                    name: null,
                    peerSlackUserId: "U01COWORKER",
                    created: 1735000000,
                    isArchived: false,
                    isExternal: false,
                  },
                  messages: [],
                  people: { U01COWORKER: "Sam Rivera" },
                  hasMore: false,
                  nextCursor: null,
                },
              };
            }
            yield* sql`
              UPDATE orchestration_v2_projection_threads
              SET payload_json = json_set(payload_json, '$.guestShare', json('{"id":"post-send-race"}'))
              WHERE thread_id = ${THREAD_ID}
            `.pipe(Effect.orDie);
            return {
              success: true,
              data: { channelId: "D0123456789", ts: "1735000001.000300" },
            };
          }),
      }),
    ),
  ),
);

it.effect(
  "preserves real status and relay error causes, and sets canRead false on empty scopes",
  () =>
    Effect.gen(function* () {
      // L4: empty scopes on an active connection cannot read.
      const emptyScopes = expectOk(
        yield* callTool("slack_get_status", {}).pipe(
          Effect.provide(
            makeLayer({
              statusResponse: {
                connected: true,
                slackUserId: "U01BRADEN01",
                slackTeamId: "T01TEAM0001",
                scopes: [],
                routineBotIds: [BOT_ID],
              },
            }),
          ),
        ),
      );
      assert.strictEqual(emptyScopes.canRead, false);

      // L2: status errors surface feature off / reconnect needed / unreachable instead of generic unavailable.
      const featureOff = expectErr(
        yield* callTool("slack_get_status", {}).pipe(
          Effect.provide(
            makeLayer({
              statusError: new TeamRelayError({
                reason: "refused",
                status: 404,
                detail: "Personal Slack access is unavailable on this TruSphere server.",
              }),
            }),
          ),
        ),
      );
      assert.strictEqual(featureOff.code, "capability_denied");
      assert.include(featureOff.message, "unavailable on this TruSphere server");

      const reconnect = expectErr(
        yield* callTool("slack_get_status", {}).pipe(
          Effect.provide(
            makeLayer({
              statusError: new TeamRelayError({
                reason: "refused",
                status: 409,
                detail: "Slack ended this connection; connect again.",
              }),
            }),
          ),
        ),
      );
      assert.include(reconnect.message, "connect again");

      // L3: relay unreachable during whoami is reported as unreachable, not capability_denied.
      const relayDown = expectErr(
        yield* callTool("slack_list_conversations", {}).pipe(
          Effect.provide(
            makeLayer({
              whoamiError: new TeamRelayError({
                reason: "unreachable",
                detail: "relay offline",
              }),
            }),
          ),
        ),
      );
      assert.strictEqual(relayDown.code, "orchestration_error");
      assert.include(relayDown.message, "unreachable");

      const signedOut = expectErr(
        yield* callTool("slack_list_conversations", {}).pipe(
          Effect.provide(
            makeLayer({
              whoamiError: new TeamRelayError({
                reason: "not-configured",
                detail: "not signed in",
              }),
            }),
          ),
        ),
      );
      assert.strictEqual(signedOut.code, "capability_denied");
      assert.include(signedOut.message, "Settings → Ping");
    }),
);

it("enforces botTurnToolPolicy: strips personal Slack on non-owner turns", () => {
  const basePolicy = { mcpServers: [], allow: ["*"], deny: [] };
  const liveOwner = botTurnToolPolicy(basePolicy, { ownerTurn: true, threadSend: true });
  for (const tool of BOT_PERSONAL_SLACK_READ_TOOLS) {
    assert.strictEqual(botToolAllowed(liveOwner, tool), true);
  }
  assert.strictEqual(botToolAllowed(liveOwner, BOT_PERSONAL_SLACK_SEND_TOOL), true);

  const otherPerson = botTurnToolPolicy(basePolicy, { ownerTurn: false, threadSend: false });
  for (const tool of [...BOT_PERSONAL_SLACK_READ_TOOLS, BOT_PERSONAL_SLACK_SEND_TOOL]) {
    assert.strictEqual(botToolAllowed(otherPerson, tool), false);
  }
});

it("keeps personal Slack tool definitions compliant and versioned (REVIEW-09)", () => {
  const tools = Object.values(PersonalSlackToolkit.tools);
  assert.deepStrictEqual(
    tools.map((tool) => tool.name),
    [...PERSONAL_SLACK_TOOL_NAMES],
  );
  const digest = tools.map((tool) => {
    const title = Option.getOrUndefined(Context.getOption(tool.annotations, Tool.Title));
    const readonly = Context.get(tool.annotations, Tool.Readonly);
    const destructive = Context.get(tool.annotations, Tool.Destructive);
    const idempotent = Context.get(tool.annotations, Tool.Idempotent);
    const openWorld = Context.get(tool.annotations, Tool.OpenWorld);
    assert.isTrue(
      /^[a-z]+_[a-z]+_[a-z_]+$/.test(tool.name),
      `snake_case domain_verb_noun: ${tool.name}`,
    );
    assert.isAtMost(tool.name.length, 64);
    assert.isString(title);
    const description = tool.description ?? "";
    assert.isAtLeast(description.length, 80);
    assert.isAtMost(description.length, 1500);
    assert.isBoolean(readonly);
    assert.isBoolean(destructive);
    assert.isBoolean(idempotent);
    assert.strictEqual(openWorld, true);
    if (tool.name === "slack_send_message") {
      assert.strictEqual(readonly, false);
      assert.strictEqual(idempotent, false);
    } else {
      assert.strictEqual(readonly, true);
      assert.strictEqual(idempotent, true);
    }
    return {
      name: tool.name,
      title,
      readonly,
      destructive,
      idempotent,
      openWorld,
      descriptionHash: bytesToHex(sha256(new TextEncoder().encode(description))).slice(0, 12),
    };
  });
  assert.strictEqual(digest.length, 6);
});
