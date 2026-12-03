import * as UsageService from "../../usage/UsageService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ServerConfig from "../../config.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  CommandId,
  DEFAULT_KIN_BACKGROUND_MODEL_SELECTION,
  EventId,
  MessageId,
  KinWakeupId,
  KinEvent,
  KinAgentId,
  KinAskId,
  KinChatId,
  KinMemberId,
  KinMessageId,
  KinPersonId,
  MemoryItemHead,
  NodeId,
  ThreadId,
  ProviderTurnId,
  ProviderSessionId,
  ProjectId,
  ProviderInstanceId,
  type RunId,
  TurnItemId,
  type ChatAttachment,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@t3tools/contracts";
import { mailRuleContentHash } from "../arrivals/ruleContent.ts";
import * as OwnerCheck from "../triggers/ownerCheck.ts";
import * as ChatService from "../chat/KinChatService.ts";
import * as ChatHub from "../chat/KinChatHub.ts";
import * as People from "../people/KinPeople.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import * as Groups from "../chat/KinGroups.ts";
import * as Presence from "../reply/KinPresence.ts";
import * as ReplyBridge from "../reply/KinReplyBridge.ts";
import { KinReplyBridge } from "../reply/KinReplyBridge.ts";
import { cutLabel } from "../reply/classify.ts";
import * as LevelGate from "./LevelGate.ts";
import * as KinChatRepository from "../chat/KinChatRepository.ts";
import * as Floor from "../floor/KinFloor.ts";
import { FLOOR_GRANT_TTL_MS } from "../floor/FloorManager.ts";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Budget from "./KinBudget.ts";
import * as KinIdentity from "../chat/KinIdentity.ts";
import * as Writer from "../memory/MemoryWriter.ts";
import { OWNER_CHAT_THREAD_PREFIX } from "./sessionAudience.ts";
import { KinCacheSessions } from "../host/cacheSessions.ts";
import * as Memory from "../memory/Memory.ts";
import { MemoryLanderHooks } from "../memory/MemoryLander.ts";
import * as SecretScan from "../memory/secretScan.ts";
import * as MemoryConfig from "../memory/MemoryConfig.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as KinIssuedTokens from "../mcp/KinIssuedTokens.ts";
import { KinAgentSessions } from "../mcp/KinAgentSessions.ts";
import * as KinLead from "./layer.ts";
import * as KinEventQueue from "./KinEventQueue.ts";
import * as KinLeadRegistry from "./KinLeadRegistry.ts";
import * as KinRecords from "../work/KinRecords.ts";
import * as KinStop from "./KinStop.ts";
import { SESSION_REFUSAL, SHARED_THREAD_PREFIX, abortChatTurns } from "./Audience.ts";
import { fullSessionRefusal } from "./AgentSession.ts";
import {
  inheritOutside,
  markOutside,
  outsideRead,
  outsideStamp,
  OUTSIDE_TOOLS,
  outsideToolAllowed,
} from "./OutsideContent.ts";
import { recordUse } from "../host/cacheParts.ts";
import { onPersonJoined } from "./ChatSharing.ts";
import { wakeEvent } from "./ChatWake.ts";
import { recordJoin } from "../chat/sharing.ts";
import { socialSeatThread } from "../social/seat.ts";
import * as TaskWake from "./TaskWake.ts";
import { sensitiveShown, turnSensitive } from "../work/sensitiveReads.ts";
import { BILLS_THREAD_PREFIX } from "./billsOnly.ts";
import { REVIEW_THREAD_PREFIX } from "./outsideReview.ts";
import * as DevClock from "../DevClock.ts";
import * as WakeupRunner from "./WakeupRunner.ts";
import { cappedOutput, KinGitHubLogin } from "../connections/GitHubLogin.ts";
import { emptyWorld, FakeGitHub, runGh } from "../github/fakeGitHub.ts";
import { KinSessionContext, KinSessionFileProbe } from "./turn/sessionContext.ts";
import { claude } from "./turn/providers/claude.ts";
import { KinServer, type Services as KinServerServices } from "../KinServer.ts";
import { KinAgentSessionPolicy } from "./sessionPolicy.ts";
import { KinWorkspace, type StoredRecipe } from "../gendocs/workspace.ts";
import { PRESETS, encodeDefinition } from "../work/registers.ts";
import * as RunSilence from "./runSilence.ts";
import * as SessionCompaction from "../host/sessionCompaction.ts";
import { WARM_SESSION_MS, KinBoot, carryFacts, decideCarry } from "./sessionCarry.ts";
import { postQuietRunCard } from "./quietRunCard.ts";
import * as HostCare from "../host/KinHostCare.ts";
import { KinRefusedModels } from "./refusedModels.ts";
import { KinHostCare } from "../host/KinHostCare.ts";
import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { makeFakeClaudeCli } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  ProviderAdapterTurnStartError,
  type ProviderAdapterV2TurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostBackup from "../hostBackup.ts";
import * as PlatformError from "effect/PlatformError";
import {
  CARRIED_TURN_NOTE,
  KinLeadPrompt,
  KinLeadPromptError,
  SESSION_CHANGES_CAP,
  type KinLeadPromptInput,
} from "./LeadPrompt.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as DateTime from "effect/DateTime";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import { provideDeterministicTestRuntime } from "../../orchestration-v2/testkit/DeterministicRuntime.ts";
import {
  harness,
  harnessWith,
  orchestrationHarness,
  laneMessage,
  ownerSays,
  run,
  seedCarry,
  seedDirectChats,
  harborviewChanged,
  wake,
  seed,
  orgId,
  agentId,
  event,
  selection,
  toolCall,
} from "./WakeupRunner.testkit.ts";
import { ProviderAdapterSteerRunError } from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderDriverKind, ProviderThreadId } from "@t3tools/contracts";

const decodeEvent = Schema.decodeSync(KinEvent);
const backgroundSelection = { ...selection, model: "invented-background" };
const blockedBackgroundSelection = {
  ...backgroundSelection,
  instanceId: ProviderInstanceId.make("codex"),
};
const backgroundProvider = {
  instanceId: selection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "0.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-08T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
} satisfies ServerProvider;
const decodeCarryStamp = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      carry: Schema.Boolean,
      reason: Schema.NullOr(Schema.String),
      lane: Schema.optional(Schema.String),
      bootId: Schema.String,
      sessionStart: KinWakeupId,
      carriedFrom: Schema.NullOr(KinWakeupId),
    }),
  ),
);
const decodeDeltaStats = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      chars: Schema.Number,
      lines: Schema.Number,
      overflow: Schema.Boolean,
      beside: Schema.Boolean,
    }),
  ),
);
const decodeStandingInstructions = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ instructions: Schema.String, standing: Schema.String })),
);
const decodeHead = Schema.decodeUnknownSync(MemoryItemHead);
const fixtureHead = (orgId: string, id: string, title: string) =>
  decodeHead({
    orgId,
    id,
    path: `deferrals/${id}.md`,
    kind: "deferral",
    title,
    status: "open",
    due: "2026-11-13T09:00+05:30",
    on_due: "start",
    recorded_at: "2026-11-08",
    valid_from: "2026-11-08",
    invalid_at: null,
    superseded_by: null,
    review_by: null,
    source: "owner-chat",
    said_by: "owner",
    trust: "owner",
    links: [],
  });
const decodeUsage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        turnTokenUsage: Schema.Struct({
          inputTokens: Schema.Number,
          cachedInputTokens: Schema.Number,
          outputTokens: Schema.Number,
        }),
      }),
    ),
  ),
);
const resolveAgent = Effect.fn("test.resolveAgent")(function* (threadId: ThreadId) {
  const identity = yield* KinIdentity.KinIdentity;
  const sessions = yield* McpSessionRegistry.McpSessionRegistry;
  const issued = yield* sessions.issue({
    threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
  });
  const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
  const scope = yield* sessions.resolve(token);
  assert.isDefined(scope);
  return yield* identity.resolveAgent(scope!);
});
const taskNotice = Effect.fn("test.taskNotice")(function* (
  threadId: ThreadId,
  parent: OrchestrationV2Run,
  key: string,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const notice = MessageId.make(`delegated-completion:${key}`);
  const completion = { generation: 1, taskIds: [NodeId.make(`task-${key}`)] };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`task-delivery-ready:${key}`),
        type: "run.updated",
        threadId,
        runId: parent.id,
        occurredAt: yield* DateTime.now,
        payload: {
          ...parent,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { messageId: notice, ...completion },
          },
        },
      },
    ],
  });
  return {
    notice,
    taskIds: completion.taskIds,
    dispatch: Effect.gen(function* () {
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`task-completion:${key}`),
        threadId,
        messageId: notice,
        text: "A delegated task finished.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: parent.id, ...completion },
      });
      const sent = yield* threads.getThreadProjection(threadId);
      return {
        run: sent.runs.find((run) => run.userMessageId === notice)!,
        message: sent.messages.find((message) => message.id === notice)!,
      };
    }),
  };
});
/** Each run's provider conversation, numbered in order of first use. */
const sessions = Effect.fn("test.sessions")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [lead] = yield* sql<{ threadId: string }>`SELECT thread_id AS "threadId" FROM kin_leads`;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projection = yield* threads.getThreadProjection(ThreadId.make(lead!.threadId));
  const numbers = new Map<string | null, number>();
  return projection.runs
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .map((run) => {
      if (!numbers.has(run.providerThreadId)) numbers.set(run.providerThreadId, numbers.size + 1);
      return numbers.get(run.providerThreadId);
    });
});

const quietRunTeammate = { _tag: "person" as const, orgId, personId: KinPersonId.make("zoya") };
const joinQuietRunChat = Effect.fn("test.joinQuietRunChat")(function* () {
  const repo = yield* KinChatRepository.KinChatRepository;
  const createdAt = "2026-11-08T00:00:00.000Z";
  yield* repo.insertPerson({
    ...quietRunTeammate,
    handle: "zoya",
    displayName: "Zoya",
    githubLogin: null,
    createdAt,
  });
  yield* repo.addMember({
    orgId,
    chatId: KinChatId.make("direct"),
    memberId: KinMemberId.make("zoya-member"),
    principal: { _tag: "person", personId: quietRunTeammate.personId },
    role: "member",
    joinedAt: createdAt,
    leftAt: null,
    mutedUntil: null,
  });
});

const privateRequest = Effect.fn("test.privateRequest")(function* (id: string, shared = false) {
  yield* seed;
  yield* seedDirectChats;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE kin_leads SET owner_chat_id = 'direct' WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
    VALUES ('direct-agent', ${orgId}, 'direct', 'agent', ${agentId}, 'member', '2026-11-08T00:00:00.000Z')`;
  if (shared) yield* joinQuietRunChat();
  const message = yield* ownerSays(id, "direct");
  yield* sql`UPDATE kin_chats SET last_seq = 1, direct_key = 'owner:lead'
    WHERE org_id = ${orgId} AND chat_id = 'direct'`;
  const repo = yield* KinChatRepository.KinChatRepository;
  const chat = Option.getOrThrow(yield* repo.getChat({ orgId, chatId: KinChatId.make("direct") }));
  const posted = Option.getOrThrow(
    yield* repo.getMessage({ orgId, messageId: KinMessageId.make(id) }),
  );
  yield* (yield* Floor.KinFloor).open(posted, chat);
  yield* (yield* KinEventQueue.KinEventQueue).enqueue(message);
});

const chatLayers = Layer.mergeAll(
  LevelGate.layer.pipe(Layer.provideMerge(ChatService.layer)),
  Presence.layer,
).pipe(Layer.provideMerge(ChatHub.layer), Layer.provideMerge(KinChatRepository.layer));

const hostCare = HostCare.layerWithoutRunner.pipe(
  Layer.provide(
    Layer.mock(ProcessRunner.ProcessRunner)({
      run: () => Effect.die("This fixture is not a managed Avalon Flow host"),
    }),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-wakeup-host-" })),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  Layer.provide(NodeServices.layer),
  Layer.provideMerge(chatLayers),
);

const readCarryHook = (threadId: ThreadId, current?: KinSessionContext["Service"]) => {
  const Runner = ClaudeAdapter.ClaudeAgentSdkQueryRunner;
  const opened: ClaudeAdapter.ClaudeAgentSdkQueryOptions[] = [];
  const policy = KinAgentSessionPolicy.of({
    refusal: () => Effect.undefined,
    webSearch: () => Effect.undefined,
    delegated: () => Effect.succeed(false),
    toolDirectories: [],
    agentName: () => Effect.undefined,
  });
  const services = Context.make(
    KinAgentSessionPolicy,
    policy,
  ) as Context.Context<KinServerServices>;
  const base = Layer.mock(Runner)({
    open: (input) =>
      Effect.sync(() => opened.push(input.options)).pipe(
        Effect.andThen(Effect.die("No SDK process in the fixture")),
      ),
  });
  return Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const runner = yield* Runner;
    yield* runner
      .open({
        threadId,
        providerSessionId: ProviderSessionId.make("test-carry"),
        options: ClaudeAdapter.makeClaudeQueryOptions({
          modelSelection: selection,
          nativeThreadId: "tidewater",
          resume: false,
          cwd: `${stateDir}/kin/memory-read`,
          attachmentsDir: "/attachments",
          environment: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: stateDir },
        }),
      })
      .pipe(Effect.exit);
    const results = yield* Effect.promise(() =>
      Promise.all(
        (opened[0]?.hooks?.UserPromptSubmit ?? []).flatMap(({ hooks }) =>
          hooks.map((hook) =>
            hook(
              {
                hook_event_name: "UserPromptSubmit",
                session_id: "tidewater",
                transcript_path: "/fixture",
                cwd: "/fixture",
                prompt: "Tidewater message",
              },
              undefined,
              { signal: new AbortController().signal },
            ),
          ),
        ),
      ),
    );
    const hook = results[0];
    const output =
      hook !== undefined && "hookSpecificOutput" in hook ? hook.hookSpecificOutput : undefined;
    return output?.hookEventName === "UserPromptSubmit" ? (output.additionalContext ?? "") : "";
  }).pipe(
    Effect.provide(
      claude.install(base).pipe(
        Layer.provide(
          Layer.succeed(KinServer, {
            taskCardUpdater: Layer.empty,
            services: Option.some(services),
            subscribeForViewer: Option.none(),
          }),
        ),
        Layer.provide(
          current === undefined
            ? KinSessionContext.layer
            : Layer.succeed(KinSessionContext, current),
        ),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
      ),
    ),
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "kin-carry-hook-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
    Effect.orDie,
  );
};
const presentFixtureSession = Layer.succeed(KinSessionFileProbe, {
  present: () => Effect.succeed(true),
});
const carryServices = (
  boot = "fixture-boot",
  recipes: () => ReadonlyArray<StoredRecipe> = () => [],
  present = presentFixtureSession,
) =>
  Layer.mergeAll(
    KinSessionContext.layer.pipe(Layer.provide(present)),
    Layer.succeed(KinBoot, boot),
    Layer.mock(KinAgentSessions)({
      recordToolList: () => {},
      lastToolList: () => "a".repeat(64),
    }),
    Layer.mock(KinWorkspace)({ recipes: () => Effect.sync(recipes) }),
  );
const carryHarness = (
  options: Parameters<typeof harness>[0] = {},
  boot?: string,
  recipes?: () => ReadonlyArray<StoredRecipe>,
  present?: typeof presentFixtureSession,
) =>
  harnessWith(
    {
      ...options,
      // The host turns copying on in its own settings; carry tests run with it on.
      settings: { kinSessionCarry: true, kinSessionFork: true, ...options.settings },
    },
    carryServices(boot, recipes, present),
  );
const seedCarryRoom = Effect.gen(function* () {
  const sql = yield* seedCarry;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at, shared_at, shared_from_seq)
    VALUES ('room', ${orgId}, 'team_group', 'Tidewater dispatch', 0, '2026-11-26', 1, 1)`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
    VALUES ('room-zoya', ${orgId}, 'room', 'person', 'zoya', 'member', '2026-11-26'),
      ('room-meera', ${orgId}, 'room', 'person', 'meera', 'member', '2026-11-26')`;
  return sql;
});
const carryRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    wakeupId: KinWakeupId;
    threadId: ThreadId;
    status: string;
    reason: string | null;
    markSource: string | null;
    endedDetail: string | null;
    lane: string | null;
    gapMs: number | null;
    companyGapMs: number | null;
    ageClock: number | null;
    lastRequestAt: number | null;
    sent: string | null;
    missed: number;
    compacted: number | null;
    captured: number;
    outsideAtBuild: number | null;
    carriedFrom: string | null;
    throwaway: number | null;
    delta: string | null;
  }>`SELECT wakeup_id AS "wakeupId", thread_id AS "threadId", status, delta_json AS delta,
    json_extract(carry_json, '$.reason') AS reason, json_extract(carry_json, '$.sent') AS sent,
    json_extract(carry_json, '$.markSource') AS "markSource",
    json_extract(carry_json, '$.outsideAtBuild') AS "outsideAtBuild",
    json_extract(carry_json, '$.carriedFrom') AS "carriedFrom",
    json_extract(carry_json, '$.throwaway') AS throwaway,
    json_extract(carry_json, '$.endedDetail') AS "endedDetail",
    json_extract(carry_json, '$.lane') AS lane,
    json_extract(carry_json, '$.gapMs') AS "gapMs",
    json_extract(carry_json, '$.companyGapMs') AS "companyGapMs",
    json_extract(carry_json, '$.ageClock') AS "ageClock",
    last_request_at AS "lastRequestAt",
    json_extract(carry_json, '$.missed') AS missed,
    json_extract(carry_json, '$.compacted') AS compacted,
    json_extract(carry_json, '$.cursorCaptured') AS captured
    FROM kin_wakeups WHERE org_id = ${orgId} ORDER BY started_at, wakeup_id`;
});
const carryProjection = Effect.gen(function* () {
  const rows = yield* carryRows;
  return yield* (yield* ThreadManagement.ThreadManagementService).getThreadProjection(
    rows.at(-1)!.threadId,
  );
});
const carriedSend = (projection: Effect.Success<typeof carryProjection>) => {
  const run = projection.runs.at(-1)!;
  return {
    run,
    text: projection.messages.find((message) => message.id === run.userMessageId)?.text,
  };
};

describe("WakeupRunner", () => {
  it.effect.each([
    { state: "paused", access: "owner", activation: 1, changed: false, reason: "paused" },
    { state: "removed", access: "owner", activation: 1, changed: false, reason: "removed" },
    { state: "on", access: "owner", activation: 2, changed: false, reason: "paused" },
    { state: "on", access: "member", activation: 1, changed: false, reason: "setter_demoted" },
    { state: "on", access: "owner", activation: 1, changed: true, reason: "wording_changed" },
    {
      state: "on",
      access: "owner",
      activation: 1,
      changed: false,
      reason: "setter_left",
      extra: "left",
    },
    {
      state: "on",
      access: "owner",
      activation: 1,
      changed: false,
      reason: "mailbox_unavailable",
      extra: "disconnected",
    },
    {
      state: "on",
      access: "owner",
      activation: 1,
      changed: false,
      reason: "destination_unavailable",
      extra: "second reader",
    },
  ] as const)(
    "records a held mail rule wake ($state, $access, $activation, changed=$changed)",
    (scenario) => {
      const chatId = KinChatId.make("owner-chat");
      const eventId = "pulse-a8c7d840";
      const ruleId = "mr_451dc7e9";
      const arrivals = ["arr_a2c71e69", "arr_a2c71e70"];
      let providerRuns = 0;
      return Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const queue = yield* KinEventQueue.KinEventQueue;
        yield* sql`UPDATE kin_chats SET kind = 'direct', direct_key = 'meera:lead' WHERE chat_id = ${chatId}`;
        yield* sql`UPDATE kin_people SET display_name = 'Rhea', access = 'owner'
          WHERE org_id = ${orgId} AND person_id = 'owner'`;
        yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, created_at, access)
          VALUES (${orgId}, 'meera', 'meera', 'Meera', '2026-11-08T00:00:00.000Z',
            ${scenario.access === "owner" ? "co_owner" : scenario.access})`;
        yield* sql`INSERT INTO kin_chat_members (org_id, chat_id, principal_kind, person_id, member_id,
        role, joined_at) VALUES (${orgId}, ${chatId}, 'person', 'meera', 'meera_member',
          'member', '2026-11-08T00:00:00Z')`;
        yield* sql`INSERT INTO kin_chat_members (org_id, chat_id, principal_kind, agent_id, member_id,
        role, joined_at) VALUES (${orgId}, ${chatId}, 'agent', ${agentId}, 'finance_member',
          'member', '2026-11-08T00:00:00Z')`;
        yield* sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind, url_host,
        auth, reach, state, created_at, updated_at) VALUES (${orgId}, 'con_a710a70', 'google',
          'Accounts', 'builtin', 'gmail.googleapis.com', 'oauth', 'closed', 'active', 1, 1)`;
        const match = '{"from":[],"subjectHas":[],"withFile":null,"classes":null}';
        const tapped = "File the Juniper Cold Chain invoice.";
        yield* sql`INSERT INTO kin_mail_rules (org_id, rule_id, connection_id, match_json, what,
        agent_id, chat_id, said_by, source_event, content_sha256, state, monthly_cap,
        created_at, updated_at, activation) VALUES (${orgId}, ${ruleId}, 'con_a710a70',
          ${match}, ${scenario.changed ? "Send the invoice." : tapped}, ${agentId}, ${chatId},
          'meera', 'tap_a830a4', ${mailRuleContentHash(match, tapped)}, ${scenario.state}, 30,
          1, 1, ${scenario.activation})`;
        yield* sql`UPDATE kin_mail_rules SET month = '2026-11', fired = 1 WHERE rule_id = ${ruleId}`;
        const extra = "extra" in scenario ? scenario.extra : undefined;
        if (extra === "left")
          yield* sql`UPDATE kin_people SET removed_at = 1 WHERE person_id = 'meera'`;
        if (extra === "disconnected")
          yield* sql`UPDATE kin_connections SET removed_at = 1 WHERE connection_id = 'con_a710a70'`;
        if (extra === "second reader")
          yield* sql`INSERT INTO kin_chat_members (org_id, chat_id, principal_kind, person_id,
            member_id, role, joined_at) VALUES (${orgId}, ${chatId}, 'person', 'owner',
            'rhea_member', 'member', '2026-11-08T00:00:00Z')`;
        for (const [index, arrivalId] of arrivals.entries()) {
          yield* sql`INSERT INTO kin_arrivals (org_id, arrival_id, connection_id, message_id, noticed_at,
          class, state, rule_id, rule_state, event_id) VALUES (${orgId}, ${arrivalId},
            'con_a710a70', ${`mail_${index}`}, 1, 'unknown_person', 'new', ${ruleId},
            ${index === 0 ? "woke" : "batched"}, ${eventId})`;
          yield* sql`INSERT INTO kin_mail_rule_runs (org_id, event_id, arrival_id, rule_id, state, manual)
          VALUES (${orgId}, ${eventId}, ${arrivalId}, ${ruleId}, ${index === 0 ? "woke" : "batched"}, 0)`;
        }
        yield* queue.enqueue(
          decodeEvent({
            _tag: "pulse",
            orgId,
            agentId,
            eventId,
            receivedAt: "2026-11-08T00:00:00.000Z",
            dedupeKey: `rule:${ruleId}:mail_0`,
            provenance: { _tag: "system" },
            factKeys: [],
            chatId,
            rule: { ruleId, activation: 1 },
          }),
        );
        yield* Fiber.join(yield* run());
        assert.strictEqual(providerRuns, 0);
        const [event] = yield* sql<{ state: string; wakeup_id: string }>`
        SELECT state, wakeup_id FROM kin_events WHERE event_id = ${eventId}`;
        assert.strictEqual(event?.state, "done");
        assert.isString(event?.wakeup_id);
        assert.deepStrictEqual(
          yield* sql`SELECT arrival_id, wakeup_id, outcome, hold_reason FROM kin_mail_rule_runs
          WHERE event_id = ${eventId} ORDER BY arrival_id`,
          arrivals.map((arrival_id) => ({
            arrival_id,
            wakeup_id: event!.wakeup_id,
            outcome: "held",
            hold_reason: scenario.reason,
          })),
        );
        // A wake that never started gives its month's run back.
        assert.deepStrictEqual(
          yield* sql`SELECT fired FROM kin_mail_rules WHERE rule_id = ${ruleId}`,
          [{ fired: 0 }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT chat_id, body FROM kin_messages WHERE author_kind = 'system'`,
          scenario.changed
            ? [
                {
                  chat_id: chatId,
                  body: "The mail rule on Accounts was changed outside Avalon Flow, so it won't run. Remove it in Settings → Connections, then ask here for it again.",
                },
              ]
            : [],
        );
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              onTurn: () =>
                Effect.sync(() => {
                  providerRuns++;
                }),
            },
            Layer.mergeAll(
              ChatHub.layer,
              KinLeadPrompt.layer.pipe(
                Layer.provide(
                  Layer.mock(Memory.Memory)({
                    query: () => Effect.succeed([]),
                    readPromptSnapshot: () =>
                      Effect.succeed({ rules: "", index: "", items: [], bodies: new Map() }),
                  }),
                ),
              ),
              Layer.mock(KinReplyBridge)({
                lane: () =>
                  Effect.succeedSome({
                    chatId,
                    mode: "notice",
                    voice: "send",
                    owed: false,
                    leadName: "Finance",
                  }),
                preparing: () => Effect.void,
                begin: () => Effect.sync(() => assert.fail("A held rule reached provider setup.")),
                end: () => Effect.void,
              }),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("does not spin the org loop while a lead with queued events is still finishing", () =>
    Effect.gen(function* () {
      const commitEntered = Deferred.makeUnsafe<void>();
      const commitRelease = Deferred.makeUnsafe<void>();
      let watchForSpin = false;
      let unsolicitedWakes = 0;
      let expectedScans = 1;
      let commits = 0;
      let readyCalls = 0;
      let subscriptions = 0;
      const writer = Layer.succeed(
        Writer.MemoryWriter,
        Writer.MemoryWriter.of({
          readRulesBook: () => Effect.die("Unused"),
          saveRulesBook: () => Effect.die("Unused"),
          stagedDeferral: () => Effect.die("unused"),
          dropStagedDeferral: () => Effect.die("unused"),
          dreamBase: () => Effect.die("unused"),
          commitDream: () => Effect.die("unused"),
          landDream: () => Effect.die("unused"),
          deleteDreamBranch: () => Effect.die("unused"),
          reconcileSharing: () => Effect.void,
          stripQuotes: () => Effect.void,
          undoChange: () => Effect.die("unused"),
          relabel: () => Effect.die("unused"),
          retire: () => Effect.die("unused"),
          restore: () => Effect.die("unused"),
          recordDecision: () => Effect.die("unused"),
          staged: () => Effect.succeed(false),
          stage: () => Effect.die("unused"),
          appendJournal: () => Effect.void,
          discard: () => Effect.void,
          commitWakeup: () =>
            Effect.gen(function* () {
              commits++;
              if (commits === 1) {
                yield* Deferred.succeed(commitEntered, undefined);
                yield* Deferred.await(commitRelease);
              }
              return { commit: `fixture-${commits}` };
            }),
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          const sql = yield* SqlClient.SqlClient;
          const runner = yield* WakeupRunner.WakeupRunner;
          yield* queue.enqueue(yield* ownerSays("loop-first"));
          yield* runner.start;
          yield* TestClock.adjust("20 seconds");
          yield* Deferred.await(commitEntered);
          // The lead is still finishing its first wake-up, with more work queued.
          watchForSpin = true;
          yield* queue.enqueue(event("loop-second"));
          yield* TestClock.adjust("35 seconds");
          assert.strictEqual(unsolicitedWakes, 0);
          assert.isAtMost(readyCalls, expectedScans);
          // Every pass shares the loop's one subscription to T3's events.
          assert.isAbove(readyCalls, 1);
          assert.strictEqual(subscriptions, 1);
          yield* Deferred.succeed(commitRelease, undefined);
          // The finish wakes the loop at once: the queued event is claimed with no clock advance,
          // where a missed wake would wait for the 60-second cap.
          while (true) {
            const changed = yield* queue.changes(orgId);
            const [second] = yield* sql<{
              state: string;
            }>`SELECT state FROM kin_events WHERE org_id = ${orgId} AND event_id = 'loop-second'`;
            if (second?.state !== "queued") break;
            yield* changed;
          }
          const states = yield* sql<{
            event_id: string;
            state: string;
          }>`SELECT event_id, state FROM kin_events WHERE org_id = ${orgId} ORDER BY event_id`;
          assert.strictEqual(states[0]?.state, "done");
          assert.notStrictEqual(states[1]?.state, "queued");
          assert.deepStrictEqual(
            (yield* sql`SELECT memory_commit FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'completed' ORDER BY started_at`)[0],
            { memory_commit: "fixture-1" },
          );
        }),
      ).pipe(
        Effect.provide(
          harnessWith(
            {
              writer,
              onReadyLeads: () => {
                readyCalls++;
              },
              onDomainSubscribe: () => {
                subscriptions++;
              },
            },
            Layer.succeed(WakeupRunner.KinWakeupHooks, {
              memoryCheckoutInvalid: () => Effect.void,
              orgWake: (source) => {
                if (source === "timer" && watchForSpin) unsolicitedWakes++;
                else expectedScans++;
              },
            }),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );
  it.effect("wakes a company created after start on its first event, not a minute later", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        const runner = yield* WakeupRunner.WakeupRunner;
        yield* runner.start;
        // Discovery has run and found no company.
        yield* TestClock.adjust("1 second");
        yield* seed;
        yield* queue.enqueue(yield* ownerSays("new-company-first"));
        yield* TestClock.adjust("20 seconds");
        const [first] = yield* sql<{ state: string }>`SELECT state FROM kin_events
          WHERE org_id = ${orgId} AND event_id = 'new-company-first'`;
        assert.notStrictEqual(first?.state, "queued");
      }),
    ).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );
  it.effect("moves a lead's thread off the shared project into its own checkout's", () =>
    Effect.gen(function* () {
      let projectId = ProjectId.make("kin:org");
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const leadThread = Effect.map(
          sql<{ threadId: string }>`SELECT thread_id AS "threadId" FROM kin_leads`,
          ([row]) => ThreadId.make(row!.threadId),
        );
        yield* wake("on-shared", "owner-chat");
        const shared = yield* leadThread;
        projectId = ProjectId.make("kin:org:lead");
        yield* wake("on-own", "owner-chat");
        const own = yield* leadThread;
        assert.notStrictEqual(own, shared);
        assert.strictEqual((yield* threads.getThreadProjection(own)).thread.projectId, projectId);
        assert.deepStrictEqual(
          yield* sql`SELECT thread_id FROM kin_agent_threads WHERE ended_at IS NULL`,
          [{ thread_id: own }],
        );
      }).pipe(Effect.provide(harness({ projectId: () => projectId })));
    }).pipe(provideDeterministicTestRuntime),
  );
  it.effect(
    "runs a turn a teammate can read on its own thread without file tools, and the owner's back on his",
    () => {
      const memory: Array<string> = [];
      // Whether the running turn saved something for the team (`LeadMemory`).
      let saved = false;
      const writer = Layer.mock(Writer.MemoryWriter)({
        appendJournal: (_org, wakeupId) => Effect.sync(() => memory.push(`journal:${wakeupId}`)),
        commitWakeup: (_org, wakeupId) =>
          Effect.sync(() => (memory.push(`commit:${wakeupId}`), { commit: "fixture" })),
        discard: (_org, wakeupId) => Effect.sync(() => memory.push(`discard:${wakeupId}`)),
        staged: () => Effect.sync(() => saved),
      });
      return Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-08T00:00:00.000Z";
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
            VALUES ('teammate', 'org', 'teammate', 'Teammate', ${at})`;
        const turn = Effect.fn("test.turn")(function* (id: string) {
          yield* wake(id, "owner-chat");
          const [lead] = yield* sql<{
            threadId: string;
          }>`SELECT thread_id AS "threadId" FROM kin_leads`;
          const [wakeup] = yield* sql<{
            audience: string;
            wakeupId: string;
          }>`SELECT audience, wakeup_id AS "wakeupId" FROM kin_wakeups
              WHERE event_ids LIKE ${`%"${id}"%`}`;
          return {
            threadId: lead!.threadId,
            audience: wakeup?.audience,
            wakeupId: wakeup?.wakeupId,
          };
        });
        const alone = yield* turn("alone");
        assert.deepStrictEqual(alone.audience, "owner_only");
        assert.isTrue(alone.threadId.startsWith("kin:"));
        // A social lead's own turn with its owner still lists Social's tools.
        const [seat] = yield* sql<{ domain: string }>`SELECT domain FROM kin_leads`;
        yield* sql`UPDATE kin_leads SET domain = 'social'`;
        assert.isTrue(yield* socialSeatThread(ThreadId.make(alone.threadId)));
        yield* sql`UPDATE kin_leads SET domain = ${seat!.domain}`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
            VALUES ('teammate-member', 'org', 'owner-chat', 'person', 'teammate', 'member', ${at})`;
        const shared = yield* turn("shared");
        assert.deepStrictEqual(shared.audience, "shared");
        assert.isTrue(shared.threadId.startsWith(SHARED_THREAD_PREFIX));
        saved = true;
        const saving = yield* turn("saving");
        assert.deepStrictEqual(saving.audience, "shared");
        saved = false;
        yield* sql`UPDATE kin_chat_members SET left_at = ${at} WHERE member_id = 'teammate-member'`;
        const again = yield* turn("again");
        assert.strictEqual(again.threadId, alone.threadId);
        assert.deepStrictEqual(
          yield* sql`SELECT thread_id, chat_id FROM kin_agent_threads WHERE ended_at IS NULL
            ORDER BY thread_id`,
          [
            { thread_id: shared.threadId, chat_id: "owner-chat" },
            { thread_id: alone.threadId, chat_id: "owner-chat" },
          ],
        );
        // The shared turn left no journal entry.
        const kept = (wakeupId: string | undefined) =>
          memory.filter(
            (write) => write === `journal:${wakeupId}` || write === `commit:${wakeupId}`,
          );
        assert.deepStrictEqual(kept(alone.wakeupId), [`commit:${alone.wakeupId}`]);
        assert.deepStrictEqual(kept(shared.wakeupId), []);
        assert.include(memory, `discard:${shared.wakeupId}`);
        // One that saved something for the team commits exactly that.
        assert.deepStrictEqual(kept(saving.wakeupId), [`commit:${saving.wakeupId}`]);
        assert.deepStrictEqual(kept(again.wakeupId), [`commit:${again.wakeupId}`]);
        // A stranger's pull request is reviewed on a thread of its own, which no other turn takes.
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(
          decodeEvent({
            _tag: "github",
            orgId,
            agentId,
            eventId: "stranger-review",
            receivedAt: at,
            dedupeKey: "poll:review:invented-org/app#7",
            provenance: { _tag: "system" },
            deliveryId: "poll:review:invented-org/app#7",
            eventName: "review",
            repo: "invented-org/app",
            summary: "review on invented-org/app#7 by stranger",
            trigger: {
              key: "review:invented-org/app#7",
              kind: "review",
              item: "pull",
              number: 7,
              url: "https://github.com/invented-org/app/pull/7",
              title: "Fix typo",
              author: "stranger",
              association: "NONE",
              inside: false,
              text: "Invented",
            },
          }),
        );
        yield* Fiber.join(yield* run());
        const [reviewed] = yield* sql<{ threadId: string; audience: string; wakeupId: string }>`
          SELECT thread_id AS "threadId", audience, wakeup_id AS "wakeupId" FROM kin_wakeups
          WHERE event_ids LIKE '%stranger-review%'`;
        assert.strictEqual(reviewed?.audience, "shared");
        assert.isTrue(reviewed!.threadId.startsWith(REVIEW_THREAD_PREFIX));
        assert.deepStrictEqual(kept(reviewed!.wakeupId), []);
        // Bills to read run on a confined thread of their own too, which no other turn takes.
        yield* sql`INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id,
            name, file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id,
            widget_id, added_by_person_id, added_at, state, event_id, reads)
          VALUES ('org', ${"a".repeat(64)}, 'kin-chat-00000000-0000-4000-8000-000000000001', 'owner-chat',
            'bills:b-1', 'IMG_0001.png', 'image', 'image/png', 68, 'b-1', 0, ${agentId},
            'owner-chat', 'bills:b-1', 'owner', 0, 'reading', 'bills-1', 1)`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(
          decodeEvent({
            _tag: "bills.read",
            orgId,
            agentId,
            eventId: "bills-1",
            receivedAt: at,
            dedupeKey: null,
            provenance: { _tag: "system" },
            chatId: "owner-chat",
            batchId: "b-1",
            bills: ["a".repeat(64)],
          }),
        );
        yield* Fiber.join(yield* run());
        const [billsTurn] = yield* sql<{ threadId: string }>`SELECT thread_id AS "threadId"
          FROM kin_wakeups WHERE event_ids LIKE '%bills-1%'`;
        assert.isTrue(billsTurn!.threadId.startsWith(BILLS_THREAD_PREFIX));
        yield* sql`UPDATE kin_chat_members SET left_at = NULL WHERE member_id = 'teammate-member'`;
        assert.strictEqual((yield* turn("after-review")).threadId, shared.threadId);
      }).pipe(Effect.provide(harness({ writer })), provideDeterministicTestRuntime);
    },
  );
  it.effect("runs each teammate's chat on its own thread and keeps the owner's", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-11-08T00:00:00.000Z";
      let seq = 0;
      for (const person of ["asha", "ravi"]) {
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
          VALUES (${person}, 'org', ${person}, ${person}, ${at})`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
          VALUES (${`dm-${person}`}, 'org', 'direct', ${`${person}:lead`}, 0, ${at})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
          VALUES (${`${person}-member`}, 'org', ${`dm-${person}`}, 'person', ${person}, 'member', ${at})`;
      }
      const says = Effect.fn("test.teammateSays")(function* (id: string, person: string) {
        seq++;
        const chatId = `dm-${person}`;
        yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
            author_member_id, author_role, kind, body, mentions_json, status, created_at)
          VALUES (${id}, 'org', ${chatId}, ${seq}, 'human', ${person}, ${`${person}-member`}, 'member',
            'text', 'Invented question', '[]', 'posted', ${at})`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(
          decodeEvent({
            _tag: "chat.message",
            orgId,
            agentId,
            eventId: id,
            receivedAt: at,
            dedupeKey: id,
            provenance: { _tag: "human", personId: person, memberId: `${person}-member` },
            chatId,
            messageId: id,
          }),
        );
        yield* Fiber.join(yield* run());
        const [row] = yield* sql<{ threadId: string }>`SELECT thread_id AS "threadId"
          FROM kin_wakeups WHERE event_ids LIKE ${`%"${id}"%`}`;
        return row!.threadId;
      });
      const thread = Effect.fn("test.thread")(function* (id: string) {
        const [row] = yield* sql<{ threadId: string }>`SELECT thread_id AS "threadId"
          FROM kin_wakeups WHERE event_ids LIKE ${`%"${id}"%`}`;
        return row!.threadId;
      });
      yield* wake("owner-first", "owner-chat");
      const owner = yield* thread("owner-first");
      const asha = yield* says("asha-1", "asha");
      const ravi = yield* says("ravi-1", "ravi");
      assert.isTrue(asha.startsWith(SHARED_THREAD_PREFIX));
      assert.isTrue(ravi.startsWith(SHARED_THREAD_PREFIX));
      assert.notStrictEqual(asha, ravi);
      assert.strictEqual(yield* says("asha-2", "asha"), asha);
      yield* wake("owner-again", "owner-chat");
      assert.strictEqual(yield* thread("owner-again"), owner);
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id, chat_id FROM kin_agent_threads WHERE ended_at IS NULL
          ORDER BY thread_id`,
        [
          { thread_id: owner, chat_id: "owner-chat" },
          ...[
            { thread_id: asha, chat_id: "dm-asha" },
            { thread_id: ravi, chat_id: "dm-ravi" },
          ].toSorted((a, b) => a.thread_id.localeCompare(b.thread_id)),
        ].toSorted((a, b) => a.thread_id.localeCompare(b.thread_id)),
      );
    }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );
  it.effect(
    "a teammate joining mid-turn aborts it: nothing kept, its events answered shared on a fresh thread",
    () => {
      const memory: Array<string> = [];
      const writer = Layer.mock(Writer.MemoryWriter)({
        appendJournal: (_org, wakeupId) => Effect.sync(() => memory.push(`journal:${wakeupId}`)),
        commitWakeup: (_org, wakeupId) =>
          Effect.sync(() => (memory.push(`commit:${wakeupId}`), { commit: "fixture" })),
        discard: (_org, wakeupId) => Effect.sync(() => memory.push(`discard:${wakeupId}`)),
        staged: () => Effect.succeed(false),
      });
      // While the first turn runs, the teammate's join commits with its abort mark.
      let during: Effect.Effect<void> = Effect.void;
      return Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-11-08T00:00:00.000Z";
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
            VALUES ('teammate', 'org', 'teammate', 'Teammate', ${at})`;
        during = sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
                VALUES ('teammate-member', 'org', 'owner-chat', 'person', 'teammate', 'member', ${at})`;
              yield* abortChatTurns({
                orgId,
                chatId: KinChatId.make("owner-chat"),
                personId: KinPersonId.make("teammate"),
              });
            }),
          )
          .pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.orDie,
            Effect.ensuring(Effect.sync(() => (during = Effect.void))),
          );
        yield* wake("asked", "owner-chat");
        const rows = sql<{
          wakeupId: string;
          status: string;
          audience: string | null;
          aborted: number;
          threadId: string | null;
        }>`SELECT wakeup_id AS "wakeupId", status, audience, aborted_at IS NOT NULL AS aborted,
            thread_id AS "threadId" FROM kin_wakeups ORDER BY started_at, wakeup_id`;
        const [first] = yield* rows;
        assert.deepInclude(first, { status: "released", audience: "owner_only", aborted: 1 });
        assert.deepStrictEqual(
          yield* sql`SELECT state, attempts, wakeup_id AS "wakeupId" FROM kin_events
            WHERE event_id = 'asked'`,
          [{ state: "queued", attempts: 0, wakeupId: null }],
        );
        assert.deepStrictEqual(
          memory.filter((write) => !write.startsWith("discard:")),
          [],
        );
        assert.include(memory, `discard:${first!.wakeupId}`);
        yield* Fiber.join(yield* run());
        const [, again] = yield* rows;
        assert.deepInclude(again, { status: "completed", audience: "shared", aborted: 0 });
        assert.isTrue(again!.threadId!.startsWith(SHARED_THREAD_PREFIX));
        assert.notStrictEqual(again!.threadId, first!.threadId);
        assert.deepStrictEqual(
          yield* sql`SELECT state, wakeup_id AS "wakeupId" FROM kin_events WHERE event_id = 'asked'`,
          [{ state: "done", wakeupId: again!.wakeupId }],
        );
        assert.notInclude(memory, `journal:${again!.wakeupId}`);
        assert.notInclude(memory, `commit:${again!.wakeupId}`);
      }).pipe(
        Effect.provide(harness({ writer, onTurn: () => during })),
        provideDeterministicTestRuntime,
      );
    },
  );
  const joinAndTimeout = Effect.fn("test.joinAndTimeout")(
    function* (joinFirst: boolean) {
      // The current quiet-card wait never returns a timeout to the runner's cleanup.
      const waitAtDeadline: typeof RunSilence.waitAsking = (threads, input) =>
        threads.waitForThread({ ...input, timeoutMs: RunSilence.RUN_SILENCE_MS });
      using _deadline = vi.spyOn(RunSilence, "waitAsking").mockImplementation(waitAtDeadline);
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const chatId = KinChatId.make("owner-chat");
      const owner = { _tag: "person" as const, orgId, personId: KinPersonId.make("owner") };
      const zoya = KinPersonId.make("zoya");
      yield* sql`UPDATE kin_people SET display_name = 'Rhea' WHERE org_id = ${orgId}
          AND person_id = ${owner.personId}`;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
          VALUES (${zoya}, ${orgId}, 'zoya', 'Zoya', '2026-11-08T00:00:00.000Z', 'member')`;
      yield* sql`INSERT INTO kin_trigger_settings (org_id, time_zone, morning_brief,
          evening_summary, dream, full_rebuild_weekday, owner_check_weekday, owner_check,
          quiet_hours_json)
          VALUES (${orgId}, 'UTC', '08:30', '18:00', '02:00', 0, 1, '09:00',
            '{"from":"22:00","to":"07:00"}')`;
      const identity = yield* KinIdentity.KinIdentity;
      const groups = yield* Groups.KinGroups.pipe(
        Effect.provide(Groups.layer),
        Effect.provideService(KinIdentity.KinIdentity, { ...identity, owner }),
      );
      const threads = yield* ThreadManagement.ThreadManagementService;
      const waitClock = yield* TestClock.make();
      const waiting = yield* Deferred.make<void>();
      const stopping = yield* Deferred.make<void>();
      const runnerServices = yield* Layer.build(WakeupRunner.layer).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ...threads,
          interruptThread: () => Effect.succeed({ type: "no_active_run" }),
          forceStopThread: (input) =>
            threads.forceStopThread(input).pipe(Effect.provideService(Clock.Clock, waitClock)),
          waitForThread: (input) =>
            threads.waitForThread(input).pipe(
              Effect.provideService(Clock.Clock, {
                ...waitClock,
                sleep: (duration) =>
                  Deferred.succeed(input.timeoutMs === 30_000 ? stopping : waiting, undefined).pipe(
                    Effect.andThen(waitClock.sleep(duration)),
                  ),
              }),
            ),
        }),
      );
      const runner = Context.get(runnerServices, WakeupRunner.WakeupRunner);
      const stop = yield* KinStop.KinStop;
      yield* stop.attach({
        ...(yield* KinStop.makeFanOut(Option.none())),
        abort: runner.abort,
      });
      yield* (yield* KinEventQueue.KinEventQueue).enqueue(yield* ownerSays("ask"));
      yield* sql`UPDATE kin_chats SET last_seq = 1 WHERE org_id = ${orgId} AND chat_id = ${chatId}`;
      const fiber = yield* runner.runOnce(orgId, agentId).pipe(Effect.forkChild);
      yield* TestClock.adjust("20 seconds");
      yield* Deferred.await(waiting);
      const [wake] = yield* sql<{ wakeupId: KinWakeupId; threadId: ThreadId; runId: RunId }>`
          SELECT wakeup_id AS "wakeupId", thread_id AS "threadId", run_id AS "runId"
          FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'running' ORDER BY wakeup_id`;
      assert.isDefined(wake);
      yield* threads
        .streamStoredEventsFrom({
          threadId: wake!.threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === wake!.runId &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const providerRun = threads.getThreadRecords(wake!.threadId, ["runs"], {
        runIds: [wake!.runId],
      });
      assert.strictEqual((yield* providerRun).runs[0]?.status, "running");

      const join = groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: zoya },
      });
      const wakeup = sql`SELECT status, aborted_at IS NOT NULL AS aborted
          FROM kin_wakeups WHERE org_id = ${orgId} AND wakeup_id = ${wake!.wakeupId}
          ORDER BY wakeup_id`;
      const notices = sql<{ body: string }>`SELECT body FROM kin_messages
          WHERE org_id = ${orgId} AND chat_id = ${chatId} AND author_kind = 'system' ORDER BY seq`;
      const expected = joinFirst
        ? "What was sent just before someone joined went unanswered. Send it again."
        : "Lead took too long and was stopped. Nothing it hadn't finished was sent. Ask again to start fresh.";
      if (joinFirst) {
        yield* join;
        assert.deepStrictEqual(yield* wakeup, [{ status: "running", aborted: 1 }]);
        assert.deepStrictEqual(yield* notices, [{ body: expected }]);
      }
      yield* waitClock.adjust(RunSilence.RUN_SILENCE_MS);
      yield* Deferred.await(stopping);
      assert.strictEqual((yield* providerRun).runs[0]?.status, "running");
      yield* waitClock.adjust("40 seconds");
      yield* Fiber.join(fiber);
      assert.strictEqual((yield* providerRun).runs[0]?.status, "interrupted");
      assert.deepStrictEqual(yield* wakeup, [
        joinFirst ? { status: "released", aborted: 1 } : { status: "timed_out", aborted: 0 },
      ]);
      if (!joinFirst) {
        assert.deepStrictEqual(yield* notices, [{ body: expected }]);
        yield* join;
      }
      assert.deepStrictEqual(yield* notices, [{ body: expected }]);
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.provide(
          ReplyBridge.layer.pipe(
            Layer.provideMerge(chatLayers),
            Layer.provideMerge(orchestrationHarness({ untilInterrupted: true })),
          ),
        ),
        provideDeterministicTestRuntime,
      ),
  );

  it.effect("a turn lost to a join and then stopped for time posts one line", () =>
    joinAndTimeout(true),
  );
  it.effect("a turn stopped for time before someone joins posts one line", () =>
    joinAndTimeout(false),
  );

  it.effect("hands the files on the messages it answers to the provider turn", () => {
    const photo = {
      type: "image" as const,
      id: "kin-chat-0f0e0d0c-0b0a-4908-8706-050403020100",
      name: "whiteboard.png",
      mimeType: "image/png",
      sizeBytes: 68,
    };
    const turnAttachments: Array<ReadonlyArray<ChatAttachment>> = [];
    return Effect.gen(function* () {
      yield* seed;
      yield* seedDirectChats;
      yield* wake("with-photo");
      assert.deepStrictEqual(turnAttachments, [[photo]]);
    }).pipe(
      Effect.provide(harness({ attachments: [photo], turnAttachments })),
      provideDeterministicTestRuntime,
    );
  });

  it.effect("handles the owner check in code without starting a provider turn", () =>
    Effect.gen(function* () {
      yield* seed;
      const queue = yield* KinEventQueue.KinEventQueue;
      const sql = yield* SqlClient.SqlClient;
      yield* queue.enqueue(event("owner-check"));
      yield* Fiber.join(yield* run());
      assert.deepEqual(
        yield* sql`SELECT state FROM kin_events WHERE org_id = ${orgId} ORDER BY event_id`,
        [{ state: "done" }],
      );
      assert.deepEqual(
        yield* sql`SELECT thread_id, status FROM kin_wakeups WHERE org_id = ${orgId} ORDER BY wakeup_id`,
        [{ thread_id: null, status: "completed" }],
      );
      assert.lengthOf(
        yield* sql`SELECT thread_id FROM kin_agent_threads WHERE org_id = ${orgId} ORDER BY thread_id`,
        0,
      );
    }).pipe(
      Effect.provide(
        harness().pipe(
          Layer.provide(Layer.mock(OwnerCheck.OwnerCheck)({ post: () => Effect.succeed([]) })),
        ),
      ),
      provideDeterministicTestRuntime,
    ),
  );
  it.effect.each([
    ["a scheduled task gone from memory", "gone", 0],
    ["a scheduled task whose native task was deleted", "deleted", 0],
    ["a scheduled task paused since its run was queued", "paused", 0],
    ["a room's routine whose setter left since its run was queued", "left", 0],
    ["a question answered or withdrawn before its day", "question", 0],
    ["a scheduled task whose memory read failed, in a turn", "unread", 1],
    ["a started deferral whose item is gone since its card was drawn", "start-gone", 0],
    ["a started deferral whose item was edited since its card was drawn", "start-edited", 0],
  ] as const)(
    "answers %s without the model when only kin_skip could answer it",
    ([, kind, turns]) =>
      Effect.gen(function* () {
        const prompts: Array<KinLeadPromptInput> = [];
        yield* Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          const sql = yield* SqlClient.SqlClient;
          if (kind === "deleted")
            yield* sql`INSERT INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
              source_event, said_by, audience, content_sha256, inbox_thread_id, created_at, updated_at)
            VALUES ('deleted-task', ${orgId}, 'schedule-item', ${agentId}, 'owner-chat', 'ask',
              'owner', 'owner_only', 'sha', 'inbox', 0, 0)`;
          if (kind === "paused" || kind === "left") {
            yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json,
                project_id, workspace_strategy_json, model_selection_json, runtime_mode,
                interaction_mode, created_by, creation_source, created_at, updated_at,
                last_run_status, run_count)
              VALUES ('live-task', 'Invented', 'Invented', 1, '{}', 'p', '{}', '{}',
                'approval-required', 'plan', 'system', 'server', '2026-11-08T00:00:00.000Z',
                '2026-11-08T00:00:00.000Z', 'never', 0)`;
            yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at,
                removed_at, access)
              VALUES ('invented-setter', ${orgId}, 'invented-setter', 'Setter',
                '2026-11-08T00:00:00.000Z', ${kind === "left" ? 1 : null}, 'co_owner')`;
            yield* sql`INSERT INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
                source_event, said_by, audience, content_sha256, inbox_thread_id, created_at,
                updated_at, pending_enabled)
              VALUES ('live-task', ${orgId}, 'schedule-item', ${agentId}, 'owner-chat', 'ask',
                'invented-setter', ${kind === "left" ? "shared" : "owner_only"}, 'sha', 'inbox', 0,
                0, ${kind === "paused" ? 0 : null})`;
          }
          const startKind = kind === "start-gone" || kind === "start-edited";
          if (startKind)
            yield* sql`INSERT INTO kin_deferral_runs (org_id, item_id, state, due_at, on_due,
                snapshot_json, updated_at)
              VALUES (${orgId}, 'def-started', 'started', 0, 'start',
                ${JSON.stringify({
                  recordedAt: "2026-11-08T00:00:00.000Z",
                  supersededBy: null,
                  links: [],
                  github: null,
                  drawn: { fingerprint: "as-drawn" },
                })}, 0)`;
          yield* queue.enqueue(
            decodeEvent({
              _tag: "deferral.due",
              orgId,
              agentId,
              eventId: "due",
              receivedAt: "2026-11-08T00:00:00.000Z",
              dedupeKey: "due",
              provenance: { _tag: "system" },
              subject:
                kind === "question"
                  ? { type: "question", questionId: "question-1" }
                  : startKind
                    ? { type: "deferral", itemId: "def-started", phase: "due" }
                    : { type: "scheduled_task", itemId: "schedule-item", runId: "fire-1" },
              lateByMs: 0,
            }),
          );
          yield* Fiber.join(yield* run());
          assert.lengthOf(prompts, turns);
          assert.deepEqual(yield* sql`SELECT state FROM kin_events ORDER BY event_id`, [
            { state: "done" },
          ]);
          assert.deepEqual(
            (yield* sql<{ threadId: string | null; status: string }>`SELECT thread_id AS "threadId",
            status FROM kin_wakeups ORDER BY wakeup_id`).map((row) => [
              row.threadId !== null,
              row.status,
            ]),
            [[turns > 0, "completed"]],
          );
          // An edited item's dropped start asks again, and a new tap takes a new start key.
          if (kind === "start-edited")
            assert.deepEqual(
              yield* sql`SELECT state, json_extract(snapshot_json, '$.restarts') AS restarts
                FROM kin_deferral_runs WHERE item_id = 'def-started'`,
              [{ state: "asked", restarts: 1 }],
            );
        }).pipe(
          Effect.provide(
            harness({
              prompts,
              ...(kind === "start-edited"
                ? {
                    readItem: (orgId, id) =>
                      Effect.succeed({
                        head: fixtureHead(orgId, id, "Invented work, edited since"),
                        body: "Body\n",
                      }),
                  }
                : {}),
              ...(kind === "unread"
                ? {
                    readItem: (orgId) =>
                      Effect.fail(
                        new Memory.MemorySyncConflict({
                          orgId,
                          operation: "read",
                          reason: "fixture",
                        }),
                      ),
                  }
                : {}),
            }),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );
  it.effect("discards a failed commit session so the next wake-up can stage", () =>
    Effect.gen(function* () {
      let owner: string | undefined;
      let commits = 0;
      const writer = Layer.succeed(
        Writer.MemoryWriter,
        Writer.MemoryWriter.of({
          readRulesBook: () => Effect.die("Unused"),
          saveRulesBook: () => Effect.die("Unused"),
          stagedDeferral: () => Effect.die("unused"),
          dropStagedDeferral: () => Effect.die("unused"),
          dreamBase: () => Effect.die("unused"),
          commitDream: () => Effect.die("unused"),
          landDream: () => Effect.die("unused"),
          deleteDreamBranch: () => Effect.die("unused"),
          reconcileSharing: () => Effect.void,
          stripQuotes: () => Effect.void,
          undoChange: () => Effect.die("unused"),
          relabel: () => Effect.die("unused"),
          retire: () => Effect.die("unused"),
          restore: () => Effect.die("unused"),
          recordDecision: () => Effect.die("unused"),
          staged: () => Effect.succeed(false),
          stage: (_org, wakeup) =>
            Effect.sync(() => {
              assert.isTrue(owner === undefined || owner === wakeup);
              owner = wakeup;
            }),
          appendJournal: (_org, wakeup) =>
            Effect.sync(() => {
              assert.isTrue(owner === undefined || owner === wakeup);
              owner = wakeup;
            }),
          discard: (_org, wakeup) =>
            Effect.sync(() => {
              if (owner === wakeup) owner = undefined;
            }),
          commitWakeup: () =>
            Effect.suspend(() =>
              ++commits === 1
                ? Effect.fail(
                    new Writer.MemoryWriteRejected({ reason: "fixture validation failure" }),
                  )
                : Effect.succeed({ commit: "fixture" }),
            ),
        }),
      );
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        yield* queue.enqueue(event("first"));
        const first = yield* run();
        assert.strictEqual((yield* Fiber.await(first))._tag, "Failure");
        assert.isUndefined(owner);
        yield* Context.get(yield* Layer.build(writer), Writer.MemoryWriter).stage(
          orgId,
          "next-wakeup",
          {
            path: "claims/test.md",
            content: "fixture",
          },
        );
        yield* Context.get(yield* Layer.build(writer), Writer.MemoryWriter).discard(
          orgId,
          "next-wakeup",
        );
        yield* queue.enqueue(event("second"));
        yield* Fiber.join(yield* run());
        assert.strictEqual(commits, 2);
      }).pipe(Effect.provide(harness({ writer })));
    }).pipe(provideDeterministicTestRuntime),
  );
  it.effect(
    "a head start claimed in the owner's quiet hours waits for the morning; urgent runs",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        const headStart = (id: string, key: string) =>
          decodeEvent({
            ...event(id),
            receivedAt: "1970-01-01T00:00:00.000Z",
            _tag: "pulse",
            dedupeKey: `${key}:0`,
            factKeys: [key],
          });
        // Midnight in the company's zone, inside the owner's quiet hours (22:00 to 07:00).
        yield* sql`INSERT INTO kin_trigger_settings (org_id, time_zone, morning_brief,
          evening_summary, dream, full_rebuild_weekday, owner_check_weekday, owner_check,
          quiet_hours_json)
        VALUES (${orgId}, 'UTC', '08:30', '18:00', '02:00', 0, 1, '09:00',
          '{"from":"22:00","to":"07:00"}')`;
        yield* queue.enqueue(headStart("quote", "quote_unanswered:QT-1:last=0"));
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(
          yield* sql`SELECT state, attempts, not_before FROM kin_events WHERE event_id = 'quote'`,
          [{ state: "queued", attempts: 0, not_before: 7 * 60 * 60_000 }],
        );
        yield* queue.enqueue(headStart("waiting", "client_waiting_on_us:CL-1:since=0"));
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(
          yield* sql`SELECT event_id, state = 'queued' AS queued FROM kin_events ORDER BY event_id`,
          [
            { event_id: "quote", queued: 1 },
            { event_id: "waiting", queued: 0 },
          ],
        );
      }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );
  it.effect(
    "uses the host default for watchdog only, leaving a person's turn on the agent model",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        const at = { receivedAt: "1970-01-01T00:00:00.000Z" };
        for (const next of [
          event("check-in"),
          decodeEvent({ ...event("quiet-check"), ...at, _tag: "pulse", factKeys: [] }),
          yield* ownerSays("asked"),
          decodeEvent({
            ...event("finding"),
            ...at,
            _tag: "watchdog",
            finding: "Check",
            itemIds: [],
          }),
        ]) {
          yield* queue.enqueue(next);
          yield* Fiber.join(yield* run());
        }
        assert.deepStrictEqual(
          yield* sql`SELECT event_id, model FROM kin_events JOIN kin_wakeups USING (org_id, wakeup_id)
          WHERE org_id = ${orgId} ORDER BY event_id`,
          [
            { event_id: "asked", model: selection.model },
            { event_id: "check-in", model: selection.model },
            { event_id: "finding", model: DEFAULT_KIN_BACKGROUND_MODEL_SELECTION.model },
            { event_id: "quiet-check", model: selection.model },
          ],
        );
      }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );
  it.effect.each([
    ["configured", backgroundSelection, false, backgroundSelection, true, undefined],
    ["nothing stored", undefined, false, DEFAULT_KIN_BACKGROUND_MODEL_SELECTION, true, undefined],
    ["explicitly off", null, false, selection, false, undefined],
    ["mixed with a person's message", backgroundSelection, true, selection, false, undefined],
    [
      "blocked by provider policy",
      blockedBackgroundSelection,
      false,
      selection,
      false,
      /turn on Agents on other providers/,
    ],
    ["default's provider unavailable", undefined, false, selection, false, /isn't available/],
    ["default's provider signed out", undefined, false, selection, false, /is signed out/],
  ] as const)(
    "records the model on a bills wake-up: %s",
    ([name, configured, mixed, expected, background, refusal]) => {
      const providers = ProviderRegistryMock.layer([
        name === "default's provider unavailable"
          ? { ...backgroundProvider, enabled: false }
          : name === "default's provider signed out"
            ? { ...backgroundProvider, auth: { status: "unauthenticated" } }
            : backgroundProvider,
      ]);
      const contexts: unknown[] = [];
      const reasons: unknown[] = [];
      return Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const queue = yield* KinEventQueue.KinEventQueue;
        const settings = yield* ServerSettings.ServerSettingsService;
        const eventId = "background-bills";
        const batchId = "background-batch";
        const hash = "a".repeat(64);
        const chatId = mixed ? `bills:${eventId}` : "owner-chat";
        if (configured !== undefined)
          yield* settings.updateSettings({ kinBackgroundModelSelection: configured });
        if (mixed) {
          // Force a mixed claim: the queue normally reserves a separate lane for each bill batch.
          yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at)
          VALUES (${chatId}, ${orgId}, 'team_group', 0, '2026-11-08')`;
          yield* queue.enqueue(yield* ownerSays("asked-with-bills", chatId));
        }
        yield* sql`INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id,
          name, file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id,
          widget_id, added_by_person_id, added_at, state, event_id, reads)
        VALUES (${orgId}, ${hash}, 'kin-chat-00000000-0000-4000-8000-000000000001', ${chatId},
          'bill-message', 'IMG_0001.png', 'image', 'image/png', 68, ${batchId}, 0, ${agentId},
          ${chatId}, 'bill-widget', 'owner', 0, 'reading', ${eventId}, 1)`;
        yield* queue.enqueue(
          decodeEvent({
            ...event(eventId),
            receivedAt: "2026-11-08T00:00:00.000Z",
            _tag: "bills.read",
            chatId,
            batchId,
            bills: [hash],
          }),
        );
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(
          yield* sql`SELECT model, status, json_array_length(event_ids) AS events FROM kin_wakeups
          WHERE org_id = ${orgId}`,
          [{ model: expected.model, status: "completed", events: mixed ? 2 : 1 }],
        );
        assert.deepStrictEqual(contexts, [background]);
        if (refusal !== undefined) assert.match(String(reasons[0]), refusal);
        else assert.deepStrictEqual(reasons, []);
        assert.deepStrictEqual(
          (yield* settings.getSettings).kinBackgroundModelSelection,
          configured,
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            harnessWith({}, providers),
            Logger.layer([
              Logger.make(({ message }) => {
                if (!Array.isArray(message)) return;
                if (message[0] === "Kin wake-up context.") contexts.push(message[1]?.background);
                if (message[0] === "Kin background model not used")
                  reasons.push(message[1]?.reason);
              }),
            ]),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );
  it.effect(
    "at the limit runs the owner's urgent turn on the agent's one model, and holds a routine",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const budget = yield* Budget.KinBudget;
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        yield* budget.set([{ _tag: "person", orgId, personId: KinPersonId.make("owner") }], {
          orgId,
          limits: { leadUnits: 0, workerUnits: 0 },
        });
        yield* queue.enqueue({
          ...event("urgent"),
          _tag: "resume",
          pausedAt: DateTime.makeUnsafe(0),
          expired: { count: 0, events: [] },
        });
        yield* queue.enqueue(event("routine"));
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(
          yield* sql`SELECT model, status FROM kin_wakeups WHERE org_id = ${orgId} ORDER BY wakeup_id`,
          [{ model: "claude-opus-4-6", status: "completed" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT event_id, state, attempts FROM kin_events WHERE org_id = ${orgId} ORDER BY event_id`,
          [
            { event_id: "routine", state: "queued", attempts: 0 },
            { event_id: "urgent", state: "done", attempts: 0 },
          ],
        );
      }).pipe(
        Effect.provide(
          harness({
            writer: Layer.effect(
              Writer.MemoryWriter,
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return Writer.MemoryWriter.of({
                  readRulesBook: () => Effect.die("Unused"),
                  saveRulesBook: () => Effect.die("Unused"),
                  stagedDeferral: () => Effect.die("unused"),
                  dropStagedDeferral: () => Effect.die("unused"),
                  stage: () => Effect.die("unused"),
                  dreamBase: () => Effect.die("unused"),
                  commitDream: () => Effect.die("unused"),
                  landDream: () => Effect.die("unused"),
                  deleteDreamBranch: () => Effect.die("unused"),
                  reconcileSharing: () => Effect.void,
                  stripQuotes: () => Effect.void,
                  undoChange: () => Effect.die("unused"),
                  relabel: () => Effect.die("unused"),
                  retire: () => Effect.die("unused"),
                  restore: () => Effect.die("unused"),
                  recordDecision: () => Effect.die("unused"),
                  staged: () => Effect.succeed(false),
                  discard: () => Effect.void,
                  appendJournal: () => Effect.die("unused"),
                  commitWakeup: Effect.fn("test.commitWakeup")(function* (org, wakeupId, outcome) {
                    assert.strictEqual(org, orgId);
                    assert.strictEqual(outcome, "completed");
                    const [row] = yield* sql<{
                      status: string;
                      runStatus: string;
                    }>`SELECT w.status, r.status AS "runStatus" FROM kin_wakeups w JOIN orchestration_v2_projection_runs r ON r.run_id = w.run_id WHERE w.wakeup_id = ${wakeupId}`.pipe(
                      Effect.orDie,
                    );
                    assert.deepStrictEqual(row, { status: "running", runStatus: "completed" });
                    return { commit: "fixture-commit" };
                  }),
                });
              }),
            ),
          }),
        ),
        provideDeterministicTestRuntime,
      ),
  );
  it.effect(
    "defers P3 until the owner-local reset without attempts and re-admits it after limits rise or go",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const budget = yield* Budget.KinBudget;
        const sql = yield* SqlClient.SqlClient;
        const people = [{ _tag: "person" as const, orgId, personId: KinPersonId.make("owner") }];
        yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'America/New_York', '09:00', '18:00', '02:00', 0, 1, '10:00', '{}')`;
        yield* budget.set(people, { orgId, limits: { leadUnits: 100, workerUnits: 100 } });
        yield* sql`UPDATE kin_budget SET lead_units = 85 WHERE org_id = ${orgId}`;
        const watchdog = (id: string) =>
          decodeEvent({
            ...event(id),
            receivedAt: "1970-01-01T00:00:00.000Z",
            _tag: "watchdog",
            finding: "Check",
            itemIds: [],
          });
        const pending = watchdog("deferred");
        yield* queue.enqueue(pending);
        yield* queue.enqueue(
          decodeEvent({
            ...event("urgent"),
            receivedAt: "1970-01-01T00:00:00.000Z",
            _tag: "resume",
            pausedAt: "1970-01-01T00:00:00.000Z",
            expired: { count: 0, events: [] },
          }),
        );
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(
          yield* sql`SELECT state, not_before, attempts FROM kin_events WHERE org_id = ${orgId} AND event_id = 'deferred' ORDER BY event_id`,
          [{ state: "queued", not_before: 18_000_000, attempts: 0 }],
        );
        yield* budget.set(people, { orgId, limits: { leadUnits: 1000, workerUnits: 100 } });
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(
          yield* sql`SELECT state, attempts FROM kin_events WHERE org_id = ${orgId} ORDER BY event_id`,
          [
            { state: "done", attempts: 0 },
            { state: "done", attempts: 0 },
          ],
        );
        // A limit again holds the next one; no limit runs it at once.
        yield* budget.set(people, { orgId, limits: { leadUnits: 100, workerUnits: 100 } });
        yield* queue.enqueue(watchdog("again"));
        yield* Fiber.join(yield* run());
        const again = sql`SELECT state FROM kin_events WHERE event_id = 'again'`;
        assert.deepStrictEqual(yield* again, [{ state: "queued" }]);
        yield* budget.set(people, { orgId, limits: { leadUnits: null, workerUnits: null } });
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(yield* again, [{ state: "done" }]);
      }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );
  it.effect("completes Pi wake-ups with disjoint snapshot counters and no turn ledger", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* (yield* KinEventQueue.KinEventQueue).enqueue(event("pi"));
      yield* Fiber.join(yield* run());
      const rows = yield* sql<{
        status: string;
        tokens_json: string;
      }>`SELECT status, tokens_json FROM kin_wakeups WHERE org_id = ${orgId}`;
      assert.strictEqual(rows[0]!.status, "completed");
      assert.include(JSON.parse(rows[0]!.tokens_json)[0].tokenUsage, {
        inputTokens: 2,
        cachedInputTokens: 100,
      });
      assert.strictEqual((yield* (yield* Budget.KinBudget).get(orgId)).leadUnits, 30);
      assert.deepStrictEqual(
        yield* sql`SELECT state, attempts FROM kin_events WHERE org_id = ${orgId}`,
        [{ state: "done", attempts: 0 }],
      );
    }).pipe(Effect.provide(harness({ piUsage: true })), provideDeterministicTestRuntime),
  );
  it.effect("never launches a lead whose stored model is on a provider it may not run on", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const models = JSON.stringify({ instanceId: "codex", model: "gpt-5.5" });
      yield* sql`UPDATE kin_leads SET models_json = ${models} WHERE agent_id = ${agentId}`;
      yield* (yield* KinEventQueue.KinEventQueue).enqueue(event("codex-lead"));
      const exit = yield* Fiber.await(yield* run());
      assert.strictEqual(exit._tag, "Failure");
      assert.include(String(exit), "Avalon Flow agents can't run on codex");
      assert.deepStrictEqual(
        yield* sql`SELECT status, thread_id FROM kin_wakeups WHERE org_id = ${orgId}`,
        [{ status: "failed", thread_id: null }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id FROM kin_leads WHERE agent_id = ${agentId}`,
        [{ thread_id: null }],
      );
    }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );
  it.effect(
    "charges failed provider turns from the exact usage recorded on the failed wake-up",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(event("failed-provider"));
        yield* sql`UPDATE kin_events SET budget_deferred = 1, not_before = 0 WHERE org_id = ${orgId}`;
        yield* Fiber.join(yield* run());
        const [row] = yield* sql<{
          status: string;
          tokens_json: string;
        }>`SELECT status, tokens_json FROM kin_wakeups WHERE org_id = ${orgId} ORDER BY wakeup_id`;
        assert.strictEqual(row!.status, "failed");
        assert.deepStrictEqual(
          yield* sql`SELECT budget_deferred, attempts FROM kin_events WHERE org_id = ${orgId} ORDER BY event_id`,
          [{ budget_deferred: 0, attempts: 1 }],
        );
        assert.strictEqual((yield* decodeUsage(row!.tokens_json)).length, 1);
        assert.deepStrictEqual(
          yield* sql`SELECT units, tokens_json FROM kin_budget_charges WHERE org_id = ${orgId} ORDER BY wakeup_id`,
          [{ units: 55.5, tokens_json: row!.tokens_json }],
        );
        assert.strictEqual((yield* (yield* Budget.KinBudget).get(orgId)).leadUnits, 55.5);
      }).pipe(Effect.provide(harness({ failed: true })), provideDeterministicTestRuntime),
  );
  it.effect.each([
    {
      failureCode: undefined,
      mode: "reply",
      owed: true,
      said: ["retrying", "retrying", "retrying_later", "gave_up"],
    },
    // No retry signs the account in: each try names the fix, and the bridge says it once.
    {
      failureCode: "authentication_failed",
      mode: "reply",
      owed: true,
      said: ["signin", "signin", "signin", "signin"],
    },
    // Review 48: an assigned entry or a worker's report owes words too, though nobody wrote.
    {
      failureCode: undefined,
      mode: "notice",
      owed: true,
      said: ["retrying", "retrying", "retrying_later", "gave_up"],
    },
    // A check-in nobody waits on retries quietly, but never ends silent.
    { failureCode: undefined, mode: "notice", owed: false, said: ["gave_up"] },
    {
      failureCode: "authentication_failed",
      mode: "notice",
      owed: false,
      said: ["signin", "signin", "signin", "signin"],
    },
  ] as const)(
    "tells the owner at once why a failed start stopped or retries ($failureCode, $mode, owed $owed)",
    ({ failureCode, mode, owed, said }) =>
      Effect.gen(function* () {
        const outcomes: Array<string> = [];
        const bridge = Layer.mock(KinReplyBridge)({
          lane: () =>
            Effect.succeedSome({
              chatId: KinChatId.make("owner-chat"),
              mode,
              owed,
              voice: "text",
              leadName: "Lead",
            }),
          preparing: () => Effect.void,
          begin: () => Effect.void,
          complete: () => Effect.void,
          end: () => Effect.void,
          failed: (input) => Effect.sync(() => void outcomes.push(input.outcome)),
        });
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(laneMessage("asked"));
          for (const wait of ["15 seconds", "60 seconds", "15 minutes", undefined] as const) {
            yield* Fiber.join(yield* run());
            if (wait !== undefined) yield* TestClock.adjust(wait);
          }
          assert.deepStrictEqual(outcomes, [...said]);
          assert.deepStrictEqual(yield* sql`SELECT state, attempts FROM kin_events`, [
            { state: "failed", attempts: 4 },
          ]);
        }).pipe(
          Effect.provide(
            harness({ failed: true, ...(failureCode === undefined ? {} : { failureCode }) }).pipe(
              Layer.provide(bridge),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );
  it.effect(
    "asks Kin to stop offering the model a provider turned an agent's own turn away on",
    () =>
      Effect.gen(function* () {
        const refused: Array<Parameters<KinRefusedModels["Service"]["refused"]>[0]> = [];
        const refusals = Layer.succeed(KinRefusedModels, {
          refused: (input) => Effect.sync(() => refused.push(input)).pipe(Effect.as(true)),
        });
        yield* Effect.gen(function* () {
          yield* seed;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(event("refused-model"));
          yield* Fiber.join(yield* run());
          assert.deepStrictEqual(
            refused.map((input) => [
              input.orgId,
              input.selection.instanceId,
              input.selection.model,
            ]),
            [[orgId, "claudeAgent", "claude-opus-4-6"]],
          );
        }).pipe(
          Effect.provide(
            harness({
              failed: true,
              failureCode: "api_error_400",
              failureMessage: `API Error: 400 unknown provider for model ${selection.model}`,
            }).pipe(Layer.provide(refusals)),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );
  it.effect(
    "retries a failed batch one at a time and gives up only on the event that cannot start",
    () =>
      Effect.gen(function* () {
        const starts: Array<ReadonlyArray<string>> = [];
        const notices: Array<{ outcome: string; wakeupId: KinWakeupId }> = [];
        const bridge = Layer.mock(KinReplyBridge)({
          lane: () =>
            Effect.succeedSome({
              chatId: KinChatId.make("owner-chat"),
              mode: "reply",
              owed: true,
              voice: "text",
              leadName: "Lead",
            }),
          preparing: () => Effect.void,
          begin: () => Effect.void,
          complete: () => Effect.void,
          end: () => Effect.void,
          failed: ({ outcome, wakeupId }) =>
            Effect.sync(() => void notices.push({ outcome, wakeupId })),
        });
        const rejectBad = Layer.effect(
          KinLeadPrompt,
          Effect.map(KinLeadPrompt, (prompt) => ({
            ...prompt,
            build: Effect.fn("test.build")(function* (input: KinLeadPromptInput) {
              const ids = input.events.map((event) => event.eventId);
              starts.push(ids);
              if (ids.some((id) => id === "c-bad"))
                return yield* new KinLeadPromptError({
                  orgId,
                  reason: "Cannot prepare this event",
                });
              return yield* prompt.build(input);
            }),
          })),
        );
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          const queue = yield* KinEventQueue.KinEventQueue;
          for (const id of ["a-good", "b-good", "c-bad"])
            yield* queue.enqueue(yield* ownerSays(id));
          const step = Effect.gen(function* () {
            const [next] = yield* queue.readyLeads(orgId);
            assert.isDefined(next);
            const now = yield* Clock.currentTimeMillis;
            if (next!.readyAt > now) yield* TestClock.adjust(next!.readyAt - now);
            const result = yield* Fiber.join(yield* run()).pipe(Effect.result);
            if (result._tag === "Failure")
              assert.instanceOf(result.failure.cause, KinLeadPromptError);
          });
          for (let turn = 0; turn < 4; turn++) yield* step;
          const states = sql`SELECT event_id, state, attempts FROM kin_events
          WHERE org_id = ${orgId} ORDER BY event_id`;
          const good = [
            { event_id: "a-good", state: "done", attempts: 0 },
            { event_id: "b-good", state: "done", attempts: 0 },
          ];
          assert.deepStrictEqual(yield* states, [
            ...good,
            { event_id: "c-bad", state: "queued", attempts: 1 },
          ]);
          for (let turn = 0; turn < 3; turn++) yield* step;
          assert.deepStrictEqual(yield* states, [
            ...good,
            { event_id: "c-bad", state: "failed", attempts: 4 },
          ]);
          assert.deepStrictEqual(starts, [
            ["a-good", "b-good", "c-bad"],
            ["a-good"],
            ["b-good"],
            ...Array.from({ length: 4 }, () => ["c-bad"]),
          ]);
          const gaveUp = notices.filter(({ outcome }) => outcome === "gave_up");
          assert.lengthOf(gaveUp, 1);
          assert.deepStrictEqual(
            yield* sql`SELECT event_ids FROM kin_wakeups
            WHERE org_id = ${orgId} AND wakeup_id = ${gaveUp[0]!.wakeupId}`,
            [{ event_ids: '["c-bad"]' }],
          );
        }).pipe(
          Effect.provide(
            WakeupRunner.layer.pipe(
              Layer.provide(rejectBad),
              Layer.provideMerge(orchestrationHarness({ settings: { kinSessionCarry: false } })),
              Layer.provide(bridge),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );
  it.effect.each([
    { replied: true, said: ["replied"], state: "done", cardTap: false },
    { replied: false, said: ["partway"], state: "failed", cardTap: false },
    // A card tap whose turn acted keeps its answer (`LeadDelivery`), so this line is its only word.
    { replied: false, said: ["partway"], state: "failed", cardTap: true },
  ] as const)(
    "a turn that fails after visible work says it stopped partway only when no reply came (replied $replied, card tap $cardTap)",
    ({ replied, said, state, cardTap }) =>
      Effect.gen(function* () {
        const outcomes: Array<string> = [];
        let db: SqlClient.SqlClient | undefined;
        const bridge = Layer.mock(KinReplyBridge)({
          lane: () =>
            Effect.succeedSome({
              chatId: KinChatId.make("owner-chat"),
              mode: "reply" as const,
              owed: true,
              voice: "text",
              leadName: "Lead",
            }),
          preparing: () => Effect.void,
          begin: () => Effect.void,
          // The run did something visible, and its reply posted, before the failure.
          complete: (input) =>
            Effect.gen(function* () {
              const sql = db!;
              yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash)
                VALUES (${input.orgId}, ${input.wakeupId}, 'item:note', 'hash')`;
              if (replied)
                yield* sql`UPDATE kin_events SET replied_at = 1 WHERE wakeup_id = ${input.wakeupId}`;
            }).pipe(Effect.orDie),
          end: () => Effect.void,
          failed: (input) => Effect.sync(() => void outcomes.push(input.outcome)),
        });
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          db = sql;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(laneMessage("asked"));
          if (cardTap)
            yield* sql`INSERT INTO kin_lead_deliveries (org_id, event_id, kind, agent_id, chat_id,
                widget_id, widget_type, state_json, fallback_body, deadline_at, status, created_at, updated_at)
              VALUES (${orgId}, 'asked', 'card_tap', ${agentId}, 'owner-chat', 'notice-card', 'choice',
                '{}', '', 3600000, 'pending', 0, 0)`;
          yield* Fiber.join(yield* run());
          assert.deepStrictEqual(outcomes, [...said]);
          assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events`, [{ state }]);
        }).pipe(Effect.provide(harness({ failed: true }).pipe(Layer.provide(bridge))));
      }).pipe(provideDeterministicTestRuntime),
  );
  it.effect("claims a runnable turn while the low-space cleanup is still running", () =>
    Effect.gen(function* () {
      using _space = vi
        .spyOn(HostBackup, "readSpace")
        .mockImplementation((folder) =>
          Effect.succeedSome({ folder, freeBytes: 128 * 1024 ** 2, totalBytes: 1024 ** 3 }),
        );
      const cleaning = yield* Deferred.make<void>();
      const finishClean = yield* Deferred.make<void>();
      const startProvider = yield* Deferred.make<void>();
      const care = Layer.mock(KinHostCare)({
        host: true,
        troubleOpen: () => Effect.succeed(false),
        clean: () =>
          Deferred.succeed(cleaning, undefined).pipe(
            Effect.andThen(Deferred.await(finishClean)),
            Effect.as({ ran: true, removed: 0, freedBytes: 0, failed: 0 }),
          ),
        storageRecovered: () => Effect.void,
        devFullDisk: Deferred.await(startProvider),
        succeeded: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(event("runnable"));
        const turn = yield* run();
        yield* Deferred.await(cleaning);
        yield* TestClock.adjust(0);
        const [beforeCleanup] = yield* sql<{ state: string }>`SELECT state FROM kin_events
          WHERE org_id = ${orgId} AND event_id = 'runnable'`;
        yield* Deferred.succeed(finishClean, undefined);
        yield* Deferred.succeed(startProvider, undefined);
        yield* Fiber.join(turn);
        assert.strictEqual(beforeCleanup?.state, "claimed");
      }).pipe(
        Effect.provide(
          harness().pipe(
            Layer.provide(
              Layer.mergeAll(
                care,
                Layer.mock(ChatService.KinChatService)({}),
                ServerConfig.layerTest(process.cwd(), { prefix: "kin-low-space-" }).pipe(
                  Layer.provide(NodeServices.layer),
                ),
              ),
            ),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );
  it.effect(
    "dispatches storage failure and recovery hooks without consuming the unclaimed event",
    () =>
      Effect.gen(function* () {
        const told: Array<string> = [];
        let seen = false;
        const care = Layer.succeed(
          KinHostCare,
          KinHostCare.of({
            host: true,
            clean: () => Effect.die("not cleaned here"),
            spaceFailed: () => Effect.die("no turn ran"),
            storageFailed: () => Effect.sync(() => ((seen = true), told.push("storage full"))),
            storageRecovered: () =>
              Effect.sync(() => {
                if (seen) told.push("told");
                seen = false;
              }),
            devFullDisk: Effect.void,
            failed: () => Effect.die("no turn ran"),
            succeeded: () => Effect.void,
            troubleOpen: () => Effect.succeed(false),
            causeFor: () => Effect.undefined,
            refresh: () => Effect.void,
            checkBackup: () => Effect.void,
            postOfflineNotice: () => Effect.die("no startup pass here"),
            status: () => Effect.die("not read here"),
            freeSpace: () => Effect.die("not tapped here"),
            backUpNow: () => Effect.die("not tapped here"),
            retry: () => Effect.die("not tapped here"),
          }),
        );
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(event("full"));
          yield* sql`CREATE TRIGGER full_disk BEFORE INSERT ON kin_wakeups
            BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`;
          assert.strictEqual((yield* Fiber.await(yield* run()))._tag, "Failure");
          assert.deepStrictEqual(told, ["storage full"]);
          assert.deepStrictEqual(yield* sql`SELECT state, attempts, wakeup_id FROM kin_events`, [
            { state: "queued", attempts: 0, wakeup_id: null },
          ]);
          yield* sql`DROP TRIGGER full_disk`;
          yield* Fiber.join(yield* run());
          assert.deepStrictEqual(told, ["storage full", "told"]);
        }).pipe(Effect.provide(harness().pipe(Layer.provide(care))));
      }).pipe(provideDeterministicTestRuntime),
  );
  it.effect(
    "a full disk after visible work keeps the partway line and opens the space trouble, though Kin cleaned",
    () =>
      Effect.gen(function* () {
        const told: Array<string> = [];
        let db: SqlClient.SqlClient | undefined;
        const bridge = Layer.mock(KinReplyBridge)({
          lane: () =>
            Effect.succeedSome({
              chatId: KinChatId.make("owner-chat"),
              mode: "reply" as const,
              owed: true,
              voice: "text",
              leadName: "Lead",
            }),
          preparing: () => Effect.void,
          begin: () => Effect.void,
          // A tool call ran before the disk filled, so a quiet retry could repeat it.
          complete: (input) =>
            db!`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash)
              VALUES (${input.orgId}, ${input.wakeupId}, 'item:note', 'hash')`.pipe(
              Effect.asVoid,
              Effect.orDie,
            ),
          end: () => Effect.void,
          failed: (input) => Effect.sync(() => void told.push(`line ${input.outcome}`)),
        });
        const care = Layer.succeed(
          KinHostCare,
          KinHostCare.of({
            host: true,
            clean: () => Effect.die("cleaned through spaceFailed"),
            spaceFailed: () => Effect.sync(() => (told.push("clean"), true)),
            storageFailed: () => Effect.void,
            storageRecovered: () => Effect.void,
            devFullDisk: Effect.void,
            failed: (input) =>
              Effect.sync(
                () => (told.push(`notice ${input.cause} ${input.eventIds.length}`), true),
              ),
            succeeded: () => Effect.void,
            troubleOpen: () => Effect.succeed(false),
            causeFor: () => Effect.undefined,
            refresh: () => Effect.void,
            checkBackup: () => Effect.void,
            postOfflineNotice: () => Effect.die("no startup pass here"),
            status: () => Effect.die("not read here"),
            freeSpace: () => Effect.die("not tapped here"),
            backUpNow: () => Effect.die("not tapped here"),
            retry: () => Effect.die("not tapped here"),
          }),
        );
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          db = sql;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(laneMessage("asked"));
          yield* Fiber.join(yield* run());
          assert.deepStrictEqual(told, ["clean", "notice space 1", "line partway"]);
          assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events`, [{ state: "failed" }]);
        }).pipe(
          Effect.provide(
            harness({ failed: true, failureMessage: "ENOSPC: no space left on device" }).pipe(
              Layer.provide(bridge),
              Layer.provide(care),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );
  it.effect(
    "runs two wake-ups on one T3 thread with distinct provider threads and captures only each run's usage",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        for (const id of ["first", "second"]) {
          yield* queue.enqueue(event(id));
          yield* Fiber.join(yield* run());
        }
        const rows = yield* sql<{
          thread_id: string;
          tokens_json: string;
          wakeup_id: string;
          model: string;
        }>`SELECT thread_id, tokens_json, wakeup_id, model FROM kin_wakeups ORDER BY started_at`;
        assert.strictEqual(rows.length, 2);
        assert.isTrue(rows.every((row) => row.model === "claude-opus-4-6"));
        assert.strictEqual(rows[0]?.thread_id, rows[1]?.thread_id);
        assert.match(rows[0]!.wakeup_id, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projection = yield* threads.getThreadProjection(ThreadId.make(rows[0]!.thread_id));
        assert.strictEqual(projection.runs.length, 2);
        assert.notEqual(projection.runs[0]?.providerThreadId, projection.runs[1]?.providerThreadId);
        assert.strictEqual(projection.providerThreads.length, 2);
        for (const row of rows) {
          const usage = yield* decodeUsage(row.tokens_json);
          assert.deepStrictEqual(usage, [
            { turnTokenUsage: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 10 } },
          ]);
        }
        const charged = yield* sql<{
          units: number;
          tokens_json: string;
        }>`SELECT units, tokens_json FROM kin_budget_charges WHERE org_id = ${orgId} ORDER BY wakeup_id`;
        assert.strictEqual(charged.length, 2);
        assert.isTrue(charged.every((charge) => charge.units === 55.5));
        assert.deepStrictEqual(
          charged.map((charge) => charge.tokens_json).toSorted(),
          rows.map((row) => row.tokens_json).toSorted(),
        );
        assert.strictEqual((yield* (yield* Budget.KinBudget).get(orgId)).leadUnits, 111);
        assert.include(yield* resolveAgent(projection.thread.id).pipe(Effect.flip), {
          reason: "not_allowed",
        });
        assert.isTrue((yield* KinIdentity.KinIdentity).isAgentThread(projection.thread.id));
        assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events ORDER BY event_id`, [
          { state: "done" },
          { state: "done" },
        ]);
      }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );
  it.effect.each([
    { kind: "direct", closed: false },
    { kind: "team_group", closed: false },
    { kind: "team_group", closed: true },
  ] as const)(
    "re-arms a lapsed $kind grant only for an open run (closed=$closed)",
    ({ kind, closed }) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const hold = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          const repo = yield* KinChatRepository.KinChatRepository;
          const floor = yield* Floor.KinFloor;
          const at = "2026-11-08T00:00:00.000Z";
          yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
            VALUES ('direct', 'org', ${kind}, ${kind === "direct" ? "owner:lead" : null}, 1, ${at})`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
            VALUES ('owner-member', 'org', 'direct', 'person', 'owner', 'owner', ${at})`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
            VALUES ('lead-member', 'org', 'direct', 'agent', 'lead', 'member', ${at})`;
          yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
              author_member_id, author_role, kind, body, mentions_json, status, created_at)
            VALUES ('hi', 'org', 'direct', 1, 'human', 'owner', 'owner-member', 'owner', 'text', 'hi', '[]',
              'posted', ${at})`;
          const scope = { orgId, chatId: KinChatId.make("direct") };
          const chat = Option.getOrThrow(yield* repo.getChat(scope));
          const message = Option.getOrThrow(
            yield* repo.getMessage({ orgId, messageId: KinMessageId.make("hi") }),
          );
          yield* floor.open(message, chat);
          // The post-time grant lapses while the server is down, before catch-up enqueues it.
          yield* TestClock.adjust(FLOOR_GRANT_TTL_MS + 60_000);
          if (closed)
            yield* sql`UPDATE kin_floor_runs SET state = 'closed'
              WHERE org_id = ${orgId} AND chat_id = ${scope.chatId}`;
          const grantExpiry = sql<{ expires_at: number }>`SELECT expires_at FROM kin_floor_grants
          WHERE org_id = ${orgId} AND agent_id = ${agentId} ORDER BY expires_at`;
          const expired = yield* grantExpiry;
          assert.lengthOf(expired, 1);
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(
            decodeEvent({
              _tag: "chat.message",
              orgId,
              agentId,
              eventId: "catch-up-hi",
              receivedAt: at,
              dedupeKey: "chat-message:hi:lead",
              provenance: { _tag: "human", personId: "owner", memberId: "owner-member" },
              chatId: "direct",
              messageId: "hi",
            }),
          );
          const fiber = yield* run();
          yield* Deferred.await(entered);
          if (closed) {
            assert.deepStrictEqual(yield* grantExpiry, expired);
            yield* Deferred.succeed(hold, undefined);
            yield* Fiber.join(fiber);
            return;
          }
          const [lead] = yield* sql<{ thread_id: string }>`SELECT thread_id FROM kin_leads`;
          const identity = yield* resolveAgent(ThreadId.make(lead!.thread_id));
          // The renewed grant lasts as long as the wake-up, so a reply 10 minutes in still lands.
          yield* TestClock.adjust("10 minutes");
          if (kind === "team_group") {
            yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at)
              VALUES ('other-group', ${orgId}, 'team_group', 0, ${at})`;
            const other = Option.getOrThrow(
              yield* repo.getChat({ orgId, chatId: KinChatId.make("other-group") }),
            );
            assert.include(yield* floor.authorize(identity, other, "answer").pipe(Effect.flip), {
              reason: "floor_not_granted",
            });
          }
          const { runId } = yield* floor.authorize(identity, chat, "answer");
          assert.isNotNull(runId);
          // The wake-up keeps the grant for its run: its next post is the same agent turn.
          assert.strictEqual((yield* floor.authorize(identity, chat, "evidence")).runId, runId);
          // A used grant is never re-armed, whatever deadline is asked for.
          const before = yield* grantExpiry;
          yield* floor.renew({
            orgId,
            agentId,
            messageIds: [KinMessageId.make("hi")],
            until: Number.MAX_SAFE_INTEGER,
          });
          assert.deepStrictEqual(yield* grantExpiry, before);
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(fiber);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(Floor.layer, KinChatRepository.layer).pipe(
              Layer.provideMerge(harness({ entered, hold })),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("keeps an unused grant while a rescue turn works, and lets it lapse once silent", () =>
    Effect.gen(function* () {
      const rescuing = yield* Deferred.make<void>();
      const rescued = yield* Deferred.make<void>();
      const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      // The run ended owing a reply; the rescue turn writes while this holds.
      const bridge = Layer.mock(KinReplyBridge)({
        lane: () =>
          Effect.succeedSome({
            chatId: KinChatId.make("direct"),
            mode: "reply" as const,
            owed: true,
            voice: "text",
            leadName: "Lead",
          }),
        preparing: () => Effect.void,
        begin: () => Effect.void,
        complete: () =>
          Deferred.succeed(rescuing, undefined).pipe(Effect.andThen(Deferred.await(rescued))),
        end: () => Effect.void,
        failed: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const repo = yield* KinChatRepository.KinChatRepository;
        const floor = yield* Floor.KinFloor;
        const at = "2026-11-08T00:00:00.000Z";
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
          VALUES ('direct', 'org', 'direct', 'owner:lead', 1, ${at})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
          VALUES ('owner-member', 'org', 'direct', 'person', 'owner', 'owner', ${at})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
          VALUES ('lead-member', 'org', 'direct', 'agent', 'lead', 'member', ${at})`;
        yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
            author_member_id, author_role, kind, body, mentions_json, status, created_at)
          VALUES ('hi', 'org', 'direct', 1, 'human', 'owner', 'owner-member', 'owner', 'text', 'hi', '[]',
            'posted', ${at})`;
        const chat = Option.getOrThrow(
          yield* repo.getChat({ orgId, chatId: KinChatId.make("direct") }),
        );
        const message = Option.getOrThrow(
          yield* repo.getMessage({ orgId, messageId: KinMessageId.make("hi") }),
        );
        yield* floor.open(message, chat);
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(laneMessage("hi", "direct"));
        const fiber = yield* run();
        yield* Deferred.await(rescuing);
        const [lead] = yield* sql<{
          threadId: string;
        }>`SELECT thread_id AS "threadId" FROM kin_leads`;
        const threadId = ThreadId.make(lead!.threadId);
        const grantLeft = Effect.gen(function* () {
          const [grant] = yield* sql<{ expiresAt: number }>`SELECT expires_at AS "expiresAt"
            FROM kin_floor_grants WHERE org_id = ${orgId} AND agent_id = ${agentId}
              AND consumed_at IS NULL ORDER BY expires_at`;
          return grant!.expiresAt - (yield* Clock.currentTimeMillis);
        });
        // The rescue turn makes a tool call every 10 minutes for half an hour.
        for (let call = 1; call <= 3; call++) {
          yield* TestClock.adjust("10 minutes");
          const now = yield* DateTime.now;
          yield* Queue.offer(domainEvents, {
            id: EventId.make(`rescue-work-${call}`),
            threadId,
            occurredAt: now,
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make(`rescue-tool-${call}`),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 100 + call,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "dynamic_tool",
              toolName: "Bash",
              input: {},
            },
          });
        }
        yield* TestClock.adjust("10 minutes");
        assert.isAbove(yield* grantLeft, 0, "a working rescue turn keeps the grant");
        yield* TestClock.adjust("10 minutes");
        assert.isAtMost(yield* grantLeft, 0, "a silent one lets it lapse");
        yield* Deferred.succeed(rescued, undefined);
        yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Floor.layer, KinChatRepository.layer).pipe(
            Layer.provideMerge(harness({ domainEvents }).pipe(Layer.provide(bridge))),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "a carried turn sends only the message, with the change list in the hook, and continues the session",
    () => {
      const reads: Array<string | undefined> = [];
      const beforeTurn = (input: ProviderAdapterV2TurnInput) =>
        Effect.gen(function* () {
          const context = yield* KinSessionContext;
          reads.push(context.take(input.threadId));
        }).pipe(Effect.provide(KinSessionContext.layer));
      return Effect.gen(function* () {
        yield* seedCarry;
        yield* wake("tidewater-first");
        yield* harborviewChanged();
        yield* wake("tidewater-second");
        assert.deepStrictEqual(yield* sessions(), [1, 1]);
        const { run, text } = carriedSend(yield* carryProjection);
        assert.notStrictEqual(run.freshContext, true);
        assert.strictEqual(text, "Tidewater message");
        assert.include(reads[1], "Harborview Cold Storage");
        assert.strictEqual(reads[0], undefined);
      }).pipe(Effect.provide(carryHarness({ beforeTurn })), provideDeterministicTestRuntime);
    },
  );

  it.live.each(["disjoint", "conflicting", "editor save"] as const)(
    "%s: the wake completes and keeps the session (a journal push race, or a save in the editor)",
    (race) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const vcs = yield* VcsProcess.VcsProcess;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const source = `${root}/source`;
        const remote = `${root}/memory.git`;
        yield* fs.makeDirectory(source);
        const git = (cwd: string, args: ReadonlyArray<string>) =>
          vcs
            .run({ operation: "WakeupTest.git", command: "git", cwd, args })
            .pipe(Effect.map(({ stdout }) => stdout.trim()));
        const commit = [
          "-c",
          "user.name=Quill Vale",
          "-c",
          "user.email=quill@example.invalid",
          "commit",
          "-am",
        ];
        const journal = "journal/2026/11-08.md";
        yield* git(source, ["init", "-b", "main"]);
        yield* fs.writeFileString(`${source}/rules.md`, "Use the first ledger.\n");
        yield* fs.makeDirectory(`${source}/journal/2026`, { recursive: true });
        yield* fs.writeFileString(`${source}/${journal}`, "Original journal.\n");
        yield* git(source, ["add", "--", "rules.md", journal]);
        yield* git(source, [...commit, "Initial memory"]);
        yield* git(root, ["clone", "--bare", "--", source, remote]);
        // An editor save has no outside push; its rules change goes through saveRulesBook.
        const editor = race === "editor save";
        const outside = race === "disjoint" ? "rules.md" : journal;
        if (!editor) {
          yield* fs.writeFileString(`${source}/${outside}`, "Use the violet ledger.\n");
          yield* git(source, [...commit, "Outside edit"]);
        }
        const outsidePush = git(source, ["push", "--", remote, "main"]);
        let raced = editor;
        const intercepted = Layer.succeed(VcsProcess.VcsProcess, {
          run: Effect.fn("WakeupTest.remoteRace")(function* (input: VcsProcess.VcsProcessInput) {
            if (
              !raced &&
              input.args.includes("push") &&
              input.args.some((arg) => arg.endsWith(":refs/heads/main"))
            ) {
              raced = true;
              yield* outsidePush.pipe(Effect.orDie);
            }
            return yield* vcs.run(input);
          }),
        });
        const outcomes = yield* Queue.unbounded<void>();
        const notices: string[] = [];
        const recovery = Layer.succeed(Memory.MemoryRecoveryHooks, {
          notify: (notice) =>
            Effect.sync(() => {
              if (notice.owner !== undefined) notices.push(notice.owner);
            }),
        });
        const config = Layer.succeed(MemoryConfig.MemoryConfig, {
          baseDirectory: root,
          directMainPush: true,
          repositories: [{ orgId, repoUrl: remote, path: "fixture" }],
        });
        const memoryLayer = Memory.layer.pipe(Layer.provide(recovery));
        let memory: Memory.Memory["Service"] | undefined;
        let saver: Writer.MemoryWriter["Service"] | undefined;
        let rules = "";
        const writer = Writer.layer.pipe(
          Layer.tap((context) =>
            Effect.sync(() => {
              saver = Context.get(context, Writer.MemoryWriter);
            }),
          ),
          Layer.provide(Layer.succeed(Writer.MemoryWriterHooks, { notify: () => Effect.void })),
          Layer.provide(
            Layer.succeed(MemoryLanderHooks, {
              settled: () => Queue.offer(outcomes, undefined).pipe(Effect.asVoid),
            }),
          ),
          Layer.provide(
            Layer.succeed(Writer.MemoryWriterAuthority, {
              resolve: (orgId, wakeupId) =>
                Effect.succeed({
                  orgId,
                  wakeupId,
                  agentId,
                  level: "L1",
                  timeZone: "UTC",
                  startedAt: "2026-11-08T00:00:00.000Z",
                  eventIds: [],
                  sources: new Map(),
                }),
            }),
          ),
          Layer.provide(
            memoryLayer.pipe(
              Layer.tap((context) =>
                Effect.sync(() => {
                  memory = Context.get(context, Memory.Memory);
                }),
              ),
            ),
          ),
          Layer.provide(recovery),
          Layer.provide(SecretScan.layer),
          Layer.provide(config),
          Layer.provide(intercepted),
          Layer.provide(NodeServices.layer),
        );
        const reads: string[] = [];
        yield* Effect.gen(function* () {
          const sql = yield* seedCarry;
          if (editor) {
            // The owner saves in the editor; the direct chat and a private group each continue.
            yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
              VALUES ('private', ${orgId}, 'team_group', 'Dispatch', 0, '2026-11-26')`;
            for (const chat of ["direct", "private"]) {
              yield* wake(`fixture-editor-${chat}-first`, chat);
              yield* Queue.take(outcomes);
            }
            const book = yield* saver!.readRulesBook(orgId);
            yield* saver!.saveRulesBook(
              { orgId, revision: book.revision, text: "Use the editor's ledger." },
              Effect.succeed("Rhea"),
            );
            for (const chat of ["direct", "private"]) {
              yield* wake(`fixture-editor-${chat}-second`, chat);
              yield* Queue.take(outcomes);
            }
            const rows = yield* carryRows;
            assert.lengthOf(rows, 4);
            for (const [first, second] of [
              [0, 2],
              [1, 3],
            ] as const)
              assert.deepInclude(rows[second], {
                threadId: rows[first]!.threadId,
                status: "completed",
                sent: "carried",
                reason: null,
              });
            assert.notStrictEqual(rows[0]!.threadId, rows[1]!.threadId);
            for (const row of rows)
              assert.isTrue(row.threadId.startsWith(OWNER_CHAT_THREAD_PREFIX));
            assert.lengthOf(reads, 2);
            for (const note of reads) {
              assert.match(
                note,
                /^# Standing rules changed since your previous turn\n\nThe owner's standing rules changed at /m,
              );
              assert.include(
                note,
                `They are now, in full: "Use the editor's ledger." This replaces`,
              );
              assert.notInclude(note, "Use the first ledger.");
            }
            return;
          }
          yield* wake("fixture-race-first");
          yield* Queue.take(outcomes);
          const [first] = yield* carryRows;
          assert.strictEqual(first?.status, "completed");
          assert.isTrue(raced);
          const stored = yield* git(root, [`--git-dir=${remote}`, "show", `main:${journal}`]);
          if (race === "disjoint") {
            assert.include(stored, `wake-up ${first!.wakeupId}`);
            assert.deepStrictEqual(notices, []);
          } else {
            assert.strictEqual(stored, "Use the violet ledger.");
            assert.lengthOf(notices, 1);
          }
          yield* wake("fixture-race-second");
          yield* Queue.take(outcomes);
          // The completed wake stays on its own chat's owner-chat thread, and the next one continues it.
          assert.isTrue(first!.threadId.startsWith(OWNER_CHAT_THREAD_PREFIX));
          assert.include((yield* carryRows).at(-1), {
            threadId: first!.threadId,
            status: "completed",
            sent: "carried",
          });
          assert.deepStrictEqual(yield* sessions(), [1, 1]);
          if (race === "disjoint") assert.include(reads[0], "Use the violet ledger.");
          else assert.lengthOf(notices, 1);
        }).pipe(
          Effect.provide(
            carryHarness({
              writer,
              prepare: (orgId, wakeupId) =>
                Effect.gen(function* () {
                  if (memory === undefined) return yield* Effect.die("No real memory service");
                  const pin = yield* memory.prepareWakeup(orgId, wakeupId);
                  rules = (yield* memory.readPromptSnapshot(orgId, pin.head)).rules;
                  return pin;
                }),
              memoryChanges: {
                changedItems: (...args) =>
                  memory?.changedItems?.(...args) ?? Effect.die("No real memory service"),
                standingChange: (...args) =>
                  memory?.standingChange(...args) ?? Effect.die("No real memory service"),
              },
              standingRules: () => rules,
              beforeTurn: ({ threadId, runOrdinal }) =>
                runOrdinal === 2
                  ? readCarryHook(threadId).pipe(
                      Effect.tap((note) => Effect.sync(() => reads.push(note))),
                      Effect.asVoid,
                    )
                  : Effect.void,
            }),
          ),
        );
      }).pipe(
        Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        Effect.scoped,
        provideDeterministicTestRuntime,
      ),
  );

  const longStanding = "Quote amounts with the currency code. ".repeat(140).trimEnd();
  it.effect.each([
    ["", "Use the ISO currency code.", 'They are, in full: "Use the ISO currency code."'],
    [
      "Use the ISO currency code.",
      "Write currency codes first.",
      'They are now, in full: "Write currency codes first." This replaces every standing rule you read earlier in this session.',
    ],
    ["Use the ISO currency code.", longStanding, JSON.stringify(longStanding)],
    [
      "Use the ISO currency code.",
      "",
      "No standing rule applies now, including those you read earlier in this session.",
    ],
    [
      "Use the ISO currency code.",
      "Write currency codes first.",
      'They are now, in full: "Write currency codes first." This replaces every standing rule you read earlier in this session.',
      "private",
    ],
  ] as const)(
    "a standing change carries the whole new document, with no old wording or actor",
    ([before, after, note, chat]) => {
      let rules: string = before;
      const reads: string[] = [];
      const beforeTurn = ({ threadId, runOrdinal }: ProviderAdapterV2TurnInput) =>
        runOrdinal === 2
          ? readCarryHook(threadId).pipe(Effect.tap((text) => Effect.sync(() => reads.push(text))))
          : Effect.void;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        if (chat !== undefined)
          yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
            VALUES ('private', ${orgId}, 'team_group', 'Dispatch', 0, '2026-11-26')`;
        yield* wake("tidewater-first", chat);
        rules = after;
        yield* wake("tidewater-second", chat);
        assert.include((yield* carryRows).at(-1), { sent: "carried", reason: null });
        assert.deepStrictEqual(yield* sessions(), [1, 1]);
        // The stamp's name is a git author string the pusher chose, so the line names no one.
        assert.match(
          reads[0]!,
          /^# Standing rules changed since your previous turn\n\nThe owner's standing rules (changed|were added|were withdrawn) at /m,
        );
        assert.notInclude(reads[0], "Rhea");
        assert.include(reads[0], note);
        if (before !== "") assert.notInclude(reads[0], before);
        assert.notMatch(reads[0]!, /^> .*The owner's standing rules/m);
      }).pipe(
        Effect.provide(carryHarness({ beforeTurn, standingRules: () => rules })),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect(
    "a rule note past the hook's bound goes in the turn's message, still outside every quote",
    () => {
      let rules = "Use the ISO currency code.";
      const reads: string[] = [];
      const beforeTurn = ({ threadId }: ProviderAdapterV2TurnInput) =>
        readCarryHook(threadId).pipe(Effect.tap((text) => Effect.sync(() => reads.push(text))));
      return Effect.gen(function* () {
        yield* seedCarry;
        yield* wake("tidewater-first");
        const oldRules = rules;
        rules = `${"Fit all stored words. ".repeat(525)}Final part of the rule.`;
        yield* wake("tidewater-second");
        assert.include((yield* carryRows).at(-1), { sent: "carried", reason: null });
        assert.deepStrictEqual(yield* sessions(), [1, 1]);
        assert.strictEqual(reads.at(-1), "");
        const text = carriedSend(yield* carryProjection).text!;
        assert.match(
          text,
          /^# Standing rules changed since your previous turn\n\nThe owner's standing rules changed at /m,
        );
        assert.include(text, `They are now, in full: ${JSON.stringify(rules)}`);
        assert.notInclude(text, oldRules);
        assert.notMatch(text, /^> .*The owner's standing rules/m);
      }).pipe(
        Effect.provide(carryHarness({ beforeTurn, standingRules: () => rules })),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each(["list", "budget", "recipe", "zone"] as const)(
    "a %s definition change continues the session with its line",
    (kind) => {
      let recipes: ReadonlyArray<StoredRecipe> = [];
      const reads: string[] = [];
      const beforeTurn = ({ threadId, runOrdinal }: ProviderAdapterV2TurnInput) =>
        runOrdinal === 2
          ? readCarryHook(threadId).pipe(Effect.tap((text) => Effect.sync(() => reads.push(text))))
          : Effect.void;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        const list = { ...PRESETS.expenses, currency: "USD" };
        const field = {
          key: "costCentre",
          label: "Cost centre",
          type: "text",
          sensitive: false,
        } as const;
        const before = yield* encodeDefinition({ ...list, fields: [] });
        const after = yield* encodeDefinition({ ...list, fields: [field] });
        if (kind === "list")
          yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at, definition_json)
            VALUES (${orgId}, 'expenses', 'Expenses', 'EX', 0, ${before})`;
        if (kind === "budget")
          yield* sql`INSERT INTO kin_money_budgets (org_id, budget_id, category, currency, limit_minor, set_by_kind, set_by_id, set_at)
            VALUES (${orgId}, 'bg-storage', 'Storage', 'USD', 1000, 'person', 'owner', 0)`;
        if (kind === "zone")
          yield* sql`INSERT INTO kin_trigger_settings VALUES
            (${orgId}, 'America/Chicago', '08:30', '18:30', '03:00', 0, 1, '09:00', '[]')`;
        yield* wake("tidewater-first");
        if (kind === "list")
          yield* sql`UPDATE kin_registers SET definition_json = ${after}, rev = rev + 1
            WHERE register_id = 'expenses'`;
        if (kind === "budget")
          yield* sql`UPDATE kin_money_budgets SET limit_minor = 2000, set_at = ${yield* Clock.currentTimeMillis}`;
        if (kind === "zone") yield* sql`UPDATE kin_trigger_settings SET time_zone = 'Asia/Kolkata'`;
        if (kind === "recipe")
          recipes = [
            {
              name: "dispatch",
              kind: "typst",
              title: "Dispatch",
              description: "",
              list: null,
              numbered: false,
              sensitive: false,
              default: false,
              inputs: [],
              computed: [],
              amount: null,
              sheets: [],
              workbook: null,
              outputs: [],
              instructions: "Text from an example must not reach a note.",
              files: [],
              commit: "a".repeat(40),
              changed: { _tag: "starter" },
              changedAt: yield* Clock.currentTimeMillis,
            },
          ];
        yield* wake("tidewater-second");
        assert.include((yield* carryRows).at(-1), { sent: "carried", reason: null });
        assert.deepStrictEqual(yield* sessions(), [1, 1]);
        const expected = {
          list: ['list "Expenses": changed', "fields: costCentre (text)", "fields: none"],
          budget: ['budget "Storage": changed', "$20", "$10"],
          recipe: ['recipe "dispatch": added', "typst", "inputs: none"],
          zone: ["the owner's time zone: changed", "Asia/Kolkata", "America/Chicago"],
        }[kind];
        for (const part of expected) assert.include(reads[0], JSON.stringify(part).slice(1, -1));
        assert.notInclude(reads[0], "Text from an example");
      }).pipe(
        Effect.provide(carryHarness({ beforeTurn }, undefined, () => recipes)),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("continues after more than 40 changed index lines with the overflow sentence", () => {
    let index = "Invented index";
    let note = "";
    const beforeTurn = ({ threadId, runOrdinal }: ProviderAdapterV2TurnInput) =>
      runOrdinal === 2
        ? readCarryHook(threadId).pipe(Effect.tap((text) => Effect.sync(() => (note = text))))
        : Effect.void;
    return Effect.gen(function* () {
      yield* seedCarry;
      yield* wake("tidewater-first");
      index += Array.from({ length: 41 }, (_, i) => `\nNew memory ${i}`).join("");
      yield* wake("tidewater-second");
      assert.include((yield* carryRows).at(-1), { sent: "carried", reason: null });
      assert.include(
        note,
        "More than 40 memory index lines changed since your previous turn; search memory for what you need.",
      );
    }).pipe(
      Effect.provide(carryHarness({ beforeTurn, memoryIndex: () => index })),
      provideDeterministicTestRuntime,
    );
  });

  // Only the rulebook has a note; every other standing part a session was briefed with still ends it.
  it.effect.each([
    [
      '- Standing permissions from the owner: "Pay Harborview invoices under $500".',
      "- Standing permissions from the owner: none.",
    ],
    ['- "Meera": co-owner', '- "Meera": member'],
  ] as const)("a standing part besides the rules still starts fresh (%s)", ([before, after]) => {
    let part: string = before;
    return Effect.gen(function* () {
      yield* seedCarry;
      yield* wake("tidewater-first");
      part = after;
      yield* wake("tidewater-second");
      assert.include((yield* carryRows).at(-1), { sent: "fresh", reason: "standing" });
      assert.deepStrictEqual(yield* sessions(), [1, 2]);
    }).pipe(
      Effect.provide(carryHarness({ standingParts: () => [part] })),
      provideDeterministicTestRuntime,
    );
  });

  it.effect(
    "a carried turn after a sensitive read continues the session and is marked before it runs",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const hold = yield* Deferred.make<void>();
        let calls = 0;
        const beforeTurn = () =>
          Effect.suspend(() =>
            ++calls === 2
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(hold)))
              : Effect.void,
          );
        yield* Effect.gen(function* () {
          const sql = yield* seedCarry;
          yield* wake("tidewater-first");
          const [first] = yield* carryRows;
          yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
          VALUES (${orgId}, ${first!.wakeupId}, 1)`;

          yield* (yield* KinEventQueue.KinEventQueue).enqueue(
            yield* ownerSays("tidewater-second", "direct"),
          );
          const fiber = yield* run();
          yield* Deferred.await(entered);
          const next = (yield* carryRows).at(-1)!;
          const markedBeforeTurn = yield* turnSensitive(orgId, next.wakeupId);
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(fiber);

          assert.deepStrictEqual(yield* sessions(), [1, 1], `carry refusal: ${next.reason}`);
          assert.strictEqual(next.sent, "carried");
          assert.isNull(next.reason);
          assert.isTrue(markedBeforeTurn);
        }).pipe(Effect.provide(carryHarness({ beforeTurn })), provideDeterministicTestRuntime);
      }),
  );

  it.effect.each([
    ["a wake that starts with outside mail continues a clean session", "mail"],
    ["an approved draft's own wake starts fresh for marked", "draft"],
  ] as const)("%s", ([, source]) => {
    const database = KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
    return Effect.gen(function* () {
      let show = false;
      let firstCall: string | undefined;
      let sensitiveAtFirstCall = false;
      const sql = yield* SqlClient.SqlClient;
      const prepare: Memory.Memory["Service"]["prepareWakeup"] = (orgId, wakeupId) =>
        Effect.gen(function* () {
          if (show && wakeupId !== undefined) {
            if (source === "mail") yield* markOutside({ orgId, wakeupId }, "check-in");
            else
              yield* sql`UPDATE kin_events SET json = json_set(json, '$.subject.approved', json('true'))
                WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
          }
          return { head: "abc", indexAsOf: DateTime.makeUnsafe(0), read: "/private/tmp" };
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
      const beforeTurn = ({ threadId }: ProviderAdapterV2TurnInput) =>
        Effect.gen(function* () {
          if (!show) return;
          firstCall = yield* fullSessionRefusal(threadId);
          const [running] = yield* sql<{ wakeupId: KinWakeupId }>`
              SELECT wakeup_id AS "wakeupId" FROM kin_wakeups WHERE thread_id = ${threadId}
                AND status = 'running'`;
          sensitiveAtFirstCall = yield* turnSensitive(orgId, running!.wakeupId);
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
      yield* Effect.gen(function* () {
        yield* seedCarry;
        yield* wake("tidewater-first");
        const [first] = yield* carryRows;
        yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
            VALUES (${orgId}, ${first!.wakeupId}, 1)`;
        show = true;
        yield* wake("tidewater-mail");
        const [, next] = yield* carryRows;
        if (source === "mail") {
          assert.strictEqual(next?.sent, "carried");
          assert.isNull(next?.reason);
          assert.deepStrictEqual(yield* sessions(), [1, 1]);
          assert.strictEqual(firstCall, SESSION_REFUSAL.outside);
          assert.isTrue(sensitiveAtFirstCall);
        } else {
          assert.include(next, { sent: "fresh", reason: "marked", markSource: "approved_draft" });
          show = false;
          yield* sql`UPDATE kin_events SET wakeup_id = NULL WHERE wakeup_id = ${next!.wakeupId}`;
          yield* wake("tidewater-after-draft");
          assert.include((yield* carryRows).at(-1), {
            sent: "fresh",
            reason: "marked",
            markSource: "approved_draft",
          });
          assert.deepStrictEqual(yield* sessions(), [1, 2, 3]);
        }
      }).pipe(
        Effect.provide(
          carryHarness({ prepare, beforeTurn, database, settings: { kinSessionFork: false } }),
        ),
      );
    }).pipe(Effect.provide(database), provideDeterministicTestRuntime);
  });

  it.effect.each([
    [
      "the wake after an outside read starts fresh for marked, even when it starts clean",
      "completed",
      "intact",
    ],
    ["a mail wake that is aborted still ends the session", "released", "aborted"],
    ["a mail wake that fails still ends the session", "failed", "unstamped"],
    ["a mail wake that is stopped still ends the session", "interrupted", "unstamped"],
    ["a mail wake that is released and retried still ends the session", "released", "retry"],
    ["a mail wake that is cut off by a restart still ends the session", "interrupted", "restart"],
    ["a released mail wake from a fresh session still ends that session", "released", "fresh"],
    ["an aborted clean wake ends the session", "released", "clean-abort"],
    [
      "an earlier mail wake without a carry stamp still marks its provider session",
      "completed",
      "older",
    ],
  ] as const)("%s", ([, status, scenario]) =>
    Effect.gen(function* () {
      const sql = yield* seedCarry;
      yield* wake("tidewater-first");
      if (scenario === "fresh") {
        yield* sql`UPDATE kin_wakeups SET context_tokens = 10_000,
          cache_measurement = '{"read":500,"written":0}' WHERE org_id = ${orgId}`;
        yield* TestClock.adjust(WARM_SESSION_MS + 1);
      }
      yield* wake("tidewater-mail");
      if (scenario === "older") {
        yield* wake("tidewater-newer");
        assert.deepStrictEqual(yield* sessions(), [1, 1, 1]);
      }
      const [, mail] = yield* carryRows;
      const aborted = scenario === "aborted" || scenario === "clean-abort";
      const dirty = scenario !== "clean-abort";
      if (dirty) yield* markOutside({ orgId, wakeupId: mail!.wakeupId }, "check-in");
      yield* sql`UPDATE kin_wakeups SET status = ${status},
        aborted_at = ${aborted ? 1 : null},
        carry_json = CASE WHEN ${scenario !== "intact" && scenario !== "fresh" && scenario !== "clean-abort"}
          THEN NULL ELSE json_remove(carry_json, '$.outsideAtBuild') END
        WHERE wakeup_id = ${mail!.wakeupId}`;
      if (scenario === "restart") {
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.bootId', 'older')
          WHERE org_id = ${orgId}`;
        yield* (yield* KinSessionContext).forget(mail!.threadId);
      }
      if (scenario === "retry") {
        yield* sql`UPDATE kin_events SET state = 'queued', wakeup_id = NULL, attempts = 1,
          not_before = NULL, replied_at = NULL
          WHERE org_id = ${orgId} AND event_id = 'tidewater-mail'`;
        yield* Fiber.join(yield* run());
      } else yield* wake("tidewater-clean");
      const next = (yield* carryRows).at(-1)!;
      assert.include(next, {
        reason: dirty ? "marked" : "ended",
        sent: "fresh",
        markSource: dirty ? "earlier_outside" : null,
      });
      assert.deepStrictEqual(
        yield* sessions(),
        scenario === "fresh" ? [1, 2, 3] : scenario === "older" ? [1, 1, 1, 2] : [1, 1, 2],
      );
      if (scenario !== "retry")
        assert.isFalse(yield* outsideRead({ orgId, wakeupId: next.wakeupId }));
    }).pipe(
      Effect.provide(
        carryHarness({ beforeTurn: (input) => readCarryHook(input.threadId).pipe(Effect.asVoid) }),
      ),
      provideDeterministicTestRuntime,
    ),
  );

  it.effect.each(["missing company time", "old stamp"] as const)(
    "a small session does not need the old company-clock stamp (%s)",
    (legacy) =>
      Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("tidewater-old");
        const [old] = yield* carryRows;
        if (legacy === "missing company time")
          yield* sql`UPDATE kin_wakeups SET last_request_kin_at = NULL WHERE wakeup_id = ${old!.wakeupId}`;
        else
          yield* sql`UPDATE kin_wakeups SET carry_json = json_remove(carry_json, '$.ageClock')
            WHERE wakeup_id = ${old!.wakeupId}`;
        yield* wake("tidewater-fresh");
        yield* wake("tidewater-follow-up");
        const [, fresh, next] = yield* carryRows;
        assert.include(fresh, { reason: null, sent: "carried" });
        assert.include(next, { reason: null, sent: "carried" });
        assert.deepStrictEqual(yield* sessions(), [1, 1, 1]);
      }).pipe(
        Effect.provide(
          carryHarness({
            beforeTurn: ({ threadId }) => readCarryHook(threadId).pipe(Effect.asVoid),
          }),
        ),
        provideDeterministicTestRuntime,
      ),
  );

  it.effect("a mail wake released and retried twice still ends its session", () => {
    let database: SqlClient.SqlClient | undefined;
    // As the prompt does (`LeadPrompt.build`): a claimed event's outside stamp marks its wake.
    const prepare: Memory.Memory["Service"]["prepareWakeup"] = (org, wakeupId) =>
      Effect.gen(function* () {
        if (database !== undefined && wakeupId !== undefined) {
          const claimed = yield* database<{ eventId: string }>`SELECT event_id AS "eventId"
            FROM kin_events WHERE org_id = ${org} AND wakeup_id = ${wakeupId}`;
          yield* inheritOutside({
            orgId: org,
            wakeupId,
            eventIds: claimed.map((row) => row.eventId),
          }).pipe(Effect.provideService(SqlClient.SqlClient, database));
        }
        return { head: "abc", indexAsOf: DateTime.makeUnsafe(0), read: "/private/tmp" };
      }).pipe(Effect.orDie);
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      database = sql;
      yield* wake("tidewater-first");
      yield* wake("tidewater-mail");
      const [, mail] = yield* carryRows;
      assert.strictEqual(mail?.sent, "carried");
      yield* markOutside({ orgId, wakeupId: mail!.wakeupId }, "check-in");
      const retry = Effect.gen(function* () {
        const last = (yield* carryRows).at(-1)!;
        yield* sql`UPDATE kin_wakeups SET status = 'released' WHERE wakeup_id = ${last.wakeupId}`;
        yield* sql`UPDATE kin_events SET state = 'queued', wakeup_id = NULL, attempts = 1,
          not_before = NULL, replied_at = NULL
          WHERE org_id = ${orgId} AND event_id = 'tidewater-mail'`;
        yield* Fiber.join(yield* run());
        return (yield* carryRows).at(-1)!;
      });
      const firstRetry = yield* retry;
      assert.include(firstRetry, {
        sent: "fresh",
        reason: "marked",
        markSource: "earlier_outside_mid_turn",
      });
      for (const attempt of [firstRetry, yield* retry]) {
        assert.include(attempt, { sent: "fresh", reason: "marked" });
        assert.isTrue(yield* outsideRead({ orgId, wakeupId: attempt.wakeupId }));
      }
      yield* wake("tidewater-clean");
      yield* wake("tidewater-follow-up");
      const [clean, followUp] = (yield* carryRows).slice(-2);
      assert.include(clean, { sent: "fresh", reason: "marked", markSource: "earlier_outside" });
      assert.include(followUp, { sent: "carried", reason: null });
      assert.deepStrictEqual(yield* sessions(), [1, 1, 2, 3, 4, 4]);
    }).pipe(
      Effect.provide(carryHarness({ prepare, settings: { kinSessionFork: false } })),
      provideDeterministicTestRuntime,
    );
  });

  it.effect("a session past the history bound starts fresh when its mail wake lies beyond it", () =>
    Effect.gen(function* () {
      const sql = yield* seedCarry;
      yield* wake("tidewater-first");
      yield* wake("tidewater-mail");
      const [first, mail] = yield* carryRows;
      yield* markOutside({ orgId, wakeupId: mail!.wakeupId }, "check-in");
      // The mail wake becomes the session's oldest member and the clean first wake its latest.
      yield* sql`UPDATE kin_wakeups SET started_at = started_at - 1000000, last_request_at = 1
        WHERE wakeup_id = ${mail!.wakeupId}`;
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
        INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status,
          event_ids, kind, carry_json, last_request_at, last_request_kin_at)
        SELECT 'bound-' || i, w.org_id, w.agent_id, w.thread_id, w.model, w.started_at - 1000 - i,
          'completed', '[]', 'upkeep', w.carry_json, 1 + i, 1 + i
        FROM kin_wakeups w, n WHERE w.wakeup_id = ${first!.wakeupId}`;
      yield* wake("tidewater-next");
      const next = (yield* carryRows).at(-1)!;
      assert.include(next, { sent: "fresh", reason: "foreign_run" });
      assert.deepStrictEqual(yield* sessions(), [1, 1, 2]);
    }).pipe(Effect.provide(carryHarness()), provideDeterministicTestRuntime),
  );

  it.effect("an already-adopted outside-marked run stays on its thread and marks it as today", () =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("tidewater-first");
        const [asked] = yield* carryRows;
        yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
            VALUES (${orgId}, ${asked!.wakeupId}, 1)`;
        const first = yield* carryProjection;
        const task = yield* taskNotice(first.thread.id, first.runs[0]!, "tidewater");
        yield* wake("tidewater-mail");
        const [clean, mail] = yield* carryRows;
        yield* markOutside({ orgId, wakeupId: mail!.wakeupId }, "file");
        assert.include(mail, { sent: "carried", reason: null });
        assert.isTrue(yield* outsideRead({ orgId, wakeupId: mail!.wakeupId }));
        const { run: notice, message } = yield* task.dispatch;
        assert.strictEqual(notice.providerThreadId, first.runs[0]!.providerThreadId);
        yield* (yield* TaskWake.make).enqueue(message);
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* threads
          .streamStoredEventsFrom({
            threadId: first.thread.id,
            afterSequence: 0,
            eventType: "provider-turn.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "provider-turn.updated" &&
                event.payload.ordinal === notice.ordinal &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const active = yield* run();
        const [claim] = yield* sql<{ wakeupId: KinWakeupId }>`SELECT wakeup_id AS "wakeupId"
            FROM kin_wakeups WHERE status = 'running' AND run_id = ${notice.id}`;
        assert.isDefined(claim);
        assert.isTrue(yield* outsideRead({ orgId, wakeupId: claim!.wakeupId }));
        assert.isTrue(yield* turnSensitive(orgId, claim!.wakeupId));
        assert.strictEqual(yield* fullSessionRefusal(first.thread.id), SESSION_REFUSAL.outside);
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(active);
        const continued = (yield* carryRows).at(-1)!;
        assert.include(continued, {
          wakeupId: claim!.wakeupId,
          threadId: first.thread.id,
          outsideAtBuild: 1,
        });
        const stamps = yield* sql<{ wakeupId: string; sessionStart: string }>`
            SELECT wakeup_id AS "wakeupId", json_extract(carry_json, '$.sessionStart') AS "sessionStart"
            FROM kin_wakeups WHERE wakeup_id IN (${clean!.wakeupId}, ${continued.wakeupId})`;
        assert.strictEqual(new Set(stamps.map((row) => row.sessionStart)).size, 1);
        yield* wake("tidewater-after");
        const after = (yield* carryRows).at(-1)!;
        assert.include(after, { sent: "fresh", reason: "marked", markSource: "earlier_outside" });
        assert.isFalse(yield* outsideRead({ orgId, wakeupId: after.wakeupId }));
        assert.deepStrictEqual(yield* sessions(), [1, 1, 1, 2]);
      }).pipe(
        Effect.provide(
          carryHarness({
            holdRunning: (ordinal) => (ordinal === 3 ? held : undefined),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("a change list over 9,000 characters goes inside the message", () =>
    Effect.gen(function* () {
      yield* seedCarry;
      yield* wake("tidewater-first");
      yield* harborviewChanged(6);
      yield* wake("tidewater-second");
      const { run, text } = carriedSend(yield* carryProjection);
      assert.notStrictEqual(run.freshContext, true);
      assert.include(text, "Harborview Cold Storage");
      assert.isAbove(text!.length, 9_000);
    }).pipe(Effect.provide(carryHarness()), provideDeterministicTestRuntime),
  );

  it.effect.each([
    ["file removed", "no_file"],
    ["marked", "marked"],
    ["cold large", "cold_large"],
    ["uncaptured", "changes"],
    ["source failure", "changes"],
    ["snapshot", "unseen"],
    ["instructions", "instructions"],
    ["model", "model"],
    ["tool_list", "tool_list"],
  ] as const)(
    "a refused carry starts a fresh session with the full prompt (%s)",
    ([scenario, reason]) => {
      let rules = "Invented standing";
      let present = true;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("tidewater-first");
        switch (scenario) {
          case "file removed":
            present = false;
            break;
          case "marked":
            rules = "New company standing rule";
            yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
              SELECT org_id, wakeup_id, 1, 'mail' FROM kin_wakeups WHERE org_id = ${orgId}`;
            break;
          case "cold large":
            yield* sql`UPDATE kin_wakeups SET context_tokens = 10_000,
              cache_measurement = '{"read":500,"written":0}' WHERE org_id = ${orgId}`;
            yield* TestClock.adjust(WARM_SESSION_MS + 1);
            break;
          case "uncaptured":
            yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.cursorCaptured', json('false'))
              WHERE org_id = ${orgId}`;
            break;
          case "source failure":
            yield* sql`DROP TABLE kin_record_comments`;
            break;
          case "snapshot":
            yield* sql`UPDATE kin_session_seen SET snapshot_json = json_remove(snapshot_json, '$.seen')`;
            break;
          case "instructions":
          case "model":
            yield* sql`UPDATE kin_wakeups SET standing_key = json_set(standing_key, ${`$.${scenario}`}, 'different')
              WHERE org_id = ${orgId}`;
            break;
          case "tool_list":
            yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.toolListSha', 'different')
              WHERE org_id = ${orgId}`;
            break;
        }
        yield* wake("tidewater-second");
        const fresh = (yield* carryRows).at(-1);
        assert.strictEqual(fresh?.reason, reason);
        if (scenario === "marked")
          assert.strictEqual(fresh?.markSource, "earlier_outside_mid_turn");
        assert.strictEqual(fresh?.sent, "fresh");
        assert.deepStrictEqual(yield* sessions(), [1, 2]);
        const sent = carriedSend(yield* carryProjection);
        assert.isTrue(sent.run.freshContext);
        assert.strictEqual(sent.text, "Wake up");
      }).pipe(
        Effect.provide(
          carryHarness(
            { standingRules: () => rules },
            undefined,
            undefined,
            Layer.succeed(KinSessionFileProbe, { present: () => Effect.sync(() => present) }),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("with the switch off, every turn is fresh with the full prompt", () =>
    Effect.gen(function* () {
      const sql = yield* seedCarry;
      yield* wake("tidewater-first");
      const [first] = yield* carryRows;
      yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
        VALUES (${orgId}, ${first!.wakeupId}, 1)`;
      yield* harborviewChanged();
      yield* wake("tidewater-second");
      const projection = yield* carryProjection;
      assert.deepStrictEqual(yield* sessions(), [1, 2]);
      assert.deepStrictEqual(
        projection.messages.filter(({ role }) => role === "user").map(({ text }) => text),
        ["Wake up", "Wake up"],
      );
      const next = (yield* carryRows).at(-1)!;
      assert.isFalse(yield* turnSensitive(orgId, next.wakeupId));
      const delta = next.delta;
      assert.isString(delta);
      const stats = yield* decodeDeltaStats(delta);
      assert.isAbove(stats.chars, 0);
      assert.include(stats, { lines: 1, overflow: false, beside: false });
    }).pipe(
      Effect.provide(carryHarness({ settings: { kinSessionCarry: false } })),
      provideDeterministicTestRuntime,
    ),
  );

  it.effect("the switch-off shadow skips a costly cold turn", () =>
    Effect.gen(function* () {
      yield* seedCarry;
      yield* wake("tidewater-first");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_wakeups SET context_tokens = 10_000,
        cache_measurement = '{"read":500,"written":0}' WHERE org_id = ${orgId}`;
      yield* TestClock.adjust(WARM_SESSION_MS + 1);
      yield* harborviewChanged();
      yield* wake("tidewater-expired");
      const [, expired] = yield* carryRows;
      assert.strictEqual(expired?.reason, "cold_large");
      assert.strictEqual(expired?.sent, "fresh");
      assert.isNull(expired?.delta);
    }).pipe(
      Effect.provide(carryHarness({ settings: { kinSessionCarry: false } })),
      provideDeterministicTestRuntime,
    ),
  );

  it.effect.each([
    ["warm first block", 31_000, 5_500, 38_000],
    ["cold first block", 16_000, 20_500, 31_000],
  ] as const)(
    "cold admission measures past the first request: %s",
    ([_start, read, written, peerRead]) =>
      Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("tidewater-first");
        const [first] = yield* carryRows;
        const counters = JSON.stringify({ read, written, input: 100 });
        const peer = JSON.stringify({ read: peerRead, written: 0, input: 100 });
        yield* sql`UPDATE kin_wakeups SET context_tokens = 40_000, cache_part = 'part',
        cache_measurement = ${counters} WHERE wakeup_id = ${first!.wakeupId}`;
        yield* sql`INSERT INTO kin_wakeups (org_id, agent_id, wakeup_id, model, started_at, status,
        event_ids, cache_part, cache_measurement)
        VALUES (${orgId}, ${agentId}, 'other-chat-request', ${selection.model}, 0,
          'completed', '[]', 'part', ${peer})`;
        yield* TestClock.adjust(WARM_SESSION_MS + 1);
        yield* wake("tidewater-after-gap");
        assert.include((yield* carryRows).at(-1), { sent: "carried", reason: null });
        assert.deepStrictEqual(yield* sessions(), [1, 1]);
      }).pipe(Effect.provide(carryHarness()), provideDeterministicTestRuntime),
  );

  it.effect("a moved dev clock with a short real gap is aged on each clock, not across them", () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const advance = (minutes: number) =>
        TestClock.adjust(minutes * 60_000).pipe(Effect.provideService(Clock.Clock, clock));
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const offset = 36 * 60 * 60_000;
      yield* fs.writeFileString(
        (yield* Path.Path).join(stateDir, DevClock.DEV_CLOCK_FILE),
        JSON.stringify({ offsetMs: offset }),
      );
      yield* Effect.gen(function* () {
        const sql = yield* seedCarry;
        const runner = yield* WakeupRunner.WakeupRunner;
        assert.strictEqual(yield* Clock.currentTimeMillis, offset);
        const queue = yield* KinEventQueue.KinEventQueue;
        const wakeAt = Effect.fn("test.wakeAt")(function* (id: string) {
          yield* queue.enqueue(yield* ownerSays(id, "direct"));
          const fiber = yield* runner.runOnce(orgId, agentId).pipe(Effect.forkChild);
          yield* TestClock.adjust("20 seconds").pipe(Effect.provideService(Clock.Clock, clock));
          yield* Fiber.join(fiber);
        });
        yield* wakeAt("tidewater-first");
        const [first] = yield* carryRows;
        assert.isBelow(first!.lastRequestAt!, offset, "the provider completed on T3's real clock");
        yield* advance(5);
        yield* wakeAt("tidewater-next");
        const [, next] = yield* carryRows;
        assert.isNull(next?.reason);
        assert.strictEqual(next?.sent, "fresh", "the switch is off");
        assert.strictEqual(next?.ageClock, 2);
        assert.strictEqual(next?.gapMs, next?.companyGapMs);
        assert.isAtLeast(next!.gapMs!, 5 * 60_000);
        assert.isAtMost(next!.gapMs!, 6 * 60_000);
        assert.deepStrictEqual(
          yield* sql`SELECT last_request_kin_at - last_request_at AS offset
            FROM kin_wakeups WHERE wakeup_id = ${first!.wakeupId}`,
          [{ offset }],
        );
      }).pipe(
        Effect.provide(
          harnessWith(
            { settings: { kinSessionCarry: false } },
            Layer.mergeAll(
              carryServices(),
              DevClock.realClockFor(ThreadLaunch.ThreadLaunchService),
              DevClock.realClockFor(ThreadManagement.ThreadManagementService),
            ).pipe(Layer.provideMerge(DevClock.layer)),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (base) => ({
              ...base,
              devUrl: new URL("http://127.0.0.1:5733"),
            })),
          ).pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-carry-clock-" })),
          ),
          ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_DEV_CLOCK: "true" })),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
      provideDeterministicTestRuntime,
    ),
  );

  it.effect("a long turn is aged from its last request, not its start", () =>
    Effect.gen(function* () {
      yield* seedCarry;
      yield* TestClock.setTime(50 * 60_000);
      yield* wake("tidewater-first");
      const [providerTurn] = (yield* carryProjection).providerTurns;
      yield* TestClock.adjust("6 minutes");
      yield* wake("tidewater-next");
      const [first, next] = yield* carryRows;
      assert.isNull(next?.reason);
      assert.strictEqual(first?.lastRequestAt, DateTime.toEpochMillis(providerTurn!.completedAt!));
    }).pipe(
      Effect.provide(
        harnessWith(
          { settings: { kinSessionCarry: false } },
          Layer.merge(
            carryServices(),
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.map(ThreadManagement.ThreadManagementService, (service) =>
                ThreadManagement.ThreadManagementService.of({
                  ...service,
                  getThreadRecords: (threadId, fields, filter) =>
                    service.getThreadRecords(threadId, fields, filter).pipe(
                      Effect.map((records) => {
                        const { providerTurns } = records as typeof records & {
                          readonly providerTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>;
                        };
                        return providerTurns === undefined
                          ? records
                          : {
                              ...records,
                              providerTurns: providerTurns.map((turn) =>
                                turn.ordinal === 1
                                  ? { ...turn, startedAt: DateTime.makeUnsafe(0) }
                                  : turn,
                              ),
                            };
                      }),
                    ),
                }),
              ),
            ),
          ),
        ),
      ),
      provideDeterministicTestRuntime,
    ),
  );

  it.effect.each([
    "worked",
    "owner group",
    "owner group digest changed",
    "other chat",
    "failed",
    "chat only",
    "confined room",
    "marked",
    "standing changed while idle",
    "org paused",
    "agent paused",
    "at limit",
    "off",
    "running",
    "too cold",
  ] as const)("compaction keeps a single warm receipt and respects %s", (scenario) => {
    const oldRule = "Use the old Tidewater code.";
    const newRule = "Use the new Juniper code.";
    let rules = oldRule;
    let standingPart = "Owner permission is active.";
    return Effect.gen(function* () {
      const room = scenario === "confined room";
      const group = scenario === "owner group" || scenario === "owner group digest changed";
      const sql = room ? yield* seedCarryRoom : yield* seedCarry;
      if (group)
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
          VALUES ('room', ${orgId}, 'team_group', 'Tidewater dispatch', 0, '2026-11-26')`;
      const chat = room || group ? "room" : "direct";
      yield* wake("tidewater-first", chat);
      yield* wake("tidewater-work", chat);
      const [first, last] = yield* carryRows;
      const fingerprint = "fixed-part";
      yield* sql`INSERT INTO kin_cache_parts VALUES (${fingerprint}, ${orgId}, ${room ? "confined" : "owner"}, ${agentId},
        ${selection.model}, ${last!.lastRequestAt}, ${last!.lastRequestAt})`;
      yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
        WHERE wakeup_id = ${first!.wakeupId}`;
      yield* sql`UPDATE kin_wakeups SET context_tokens = 46_000, cache_part = ${fingerprint}
        WHERE wakeup_id = ${last!.wakeupId}`;
      if (scenario === "standing changed while idle") standingPart = "Owner permission is gone.";
      if (scenario === "marked") yield* markOutside({ orgId, wakeupId: first!.wakeupId }, "file");
      if (scenario === "worked" || group)
        yield* sensitiveShown({ orgId, wakeupId: first!.wakeupId });
      if (scenario === "org paused")
        yield* sql`INSERT INTO kin_org_state (org_id,paused,paused_at,paused_by)
          VALUES (${orgId},1,1,'owner')`;
      if (scenario === "agent paused")
        yield* sql`UPDATE kin_agents SET paused_at = '2026-11-29T00:00:00Z' WHERE org_id = ${orgId}`;
      if (scenario === "at limit") {
        yield* (yield* Budget.KinBudget).set(
          [{ _tag: "person", orgId, personId: KinPersonId.make("owner") }],
          { orgId, limits: { leadUnits: 100, workerUnits: null } },
        );
        yield* sql`UPDATE kin_budget SET lead_units = 150 WHERE org_id = ${orgId}`;
      }
      if (scenario === "running")
        yield* sql`INSERT INTO kin_wakeups (wakeup_id,org_id,agent_id,model,started_at,status,event_ids)
          VALUES ('other-turn',${orgId},${agentId},${selection.model},9999999,'running','[]')`;
      yield* TestClock.adjust(scenario === "too cold" ? "56 minutes" : "52 minutes");
      let requests = 0;
      const runCompaction = SessionCompaction.check({
        now: Clock.currentTimeMillis,
        settings: (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
          Effect.map((s) => ({ ...s, kinSessionUpkeep: scenario !== "off" })),
        ),
        roster: () => "a".repeat(64),
        request: Effect.fn("test.compact")(function* (_candidate, _session, stillDue) {
          assert.isTrue(yield* stillDue);
          requests++;
          return {
            status: scenario === "failed" ? ("failed" as const) : ("completed" as const),
            summary: "Dispatch has an open rate question for 16:00.",
            usage: { read: 46000, written: 34, input: 5, output: 310, cost: 0.012 },
          };
        }),
      });
      if (scenario === "owner group digest changed") {
        // Adding an agent changes the digest without widening the human audience or ending the thread.
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
          VALUES ('room-lead', ${orgId}, 'room', 'agent', ${agentId}, 'member', '2026-11-26')`;
      }
      yield* runCompaction;
      yield* runCompaction;
      const ledger = yield* sql`SELECT kind, thread_id, run_id, event_ids FROM kin_wakeups
        WHERE json_extract(carry_json, '$.action') = 'compaction'`;
      if (
        scenario !== "worked" &&
        scenario !== "other chat" &&
        scenario !== "failed" &&
        scenario !== "owner group"
      ) {
        assert.strictEqual(requests, 0);
        assert.deepStrictEqual(ledger, []);
        return;
      }
      assert.strictEqual(requests, 1);
      assert.deepStrictEqual(ledger, [
        { kind: "upkeep", thread_id: null, run_id: null, event_ids: "[]" },
      ]);
      assert.lengthOf(
        yield* sql`SELECT * FROM kin_budget_charges WHERE wakeup_id LIKE 'kin-compaction:%'`,
        1,
      );
      if (scenario === "failed") {
        assert.deepStrictEqual(
          yield* sql`SELECT status FROM kin_wakeups WHERE json_extract(carry_json, '$.action') = 'compaction'`,
          [{ status: "failed" }],
        );
        yield* TestClock.adjust("8 minutes");
        yield* wake("tidewater-after-failed-maintenance");
        assert.include((yield* carryRows).at(-1), { reason: "cold_large", sent: "fresh" });
        assert.notInclude(carriedSend(yield* carryProjection).text, "open rate question");
        return;
      }
      if (scenario === "other chat") {
        yield* wake("wrong-chat", "other-direct");
        assert.notInclude(carriedSend(yield* carryProjection).text, "open rate question");
        assert.notEqual((yield* carryRows).at(-1)?.reason, "summary");
        return;
      }
      rules = newRule;
      yield* wake("tidewater-restarted", chat);
      const next = (yield* carryRows).findLast((one) => one.reason === "summary");
      assert.isDefined(next, JSON.stringify(yield* carryRows));
      const sent = carriedSend(yield* carryProjection);
      assert.isTrue(sent.run.freshContext);
      assert.match(
        sent.text!,
        /# Standing rules\n\nUse the new Juniper code\.[\s\S]*# This chat so far[\s\S]*open rate question/,
      );
      assert.notInclude(sent.text!, oldRule);
      assert.notInclude(sent.text!, "# Standing rules changed since your previous turn");
      // The summary holds what the old session was shown, so it keeps that session's marks.
      assert.isTrue(yield* turnSensitive(orgId, next!.wakeupId));
    }).pipe(
      Effect.provide(
        carryHarness({
          includeRulebook: true,
          standingRules: () => rules,
          standingParts: () => [standingPart],
          toolOutputs:
            scenario === "chat only"
              ? []
              : [{ tool: "memory_search", output: "Invented record key W-6" }],
          beforeTurn: ({ threadId }) => readCarryHook(threadId).pipe(Effect.asVoid),
        }),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect.each([
    [
      "owner permission withdrawn",
      "Standing permissions from the owner: pay invoices under 500 USD.",
      "Standing permissions from the owner: none.",
    ],
    ["co-owner demoted", '"Meera": co-owner', '"Meera": member'],
    ["older snapshot", "Owner permissions unchanged.", "Owner permissions unchanged."],
  ] as const)(
    "a changed standing part starts fresh across a restart: %s",
    ([name, before, after]) => {
      let part: string = before;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("tidewater-first");
        if (name === "older snapshot")
          yield* sql`UPDATE kin_session_seen SET snapshot_json = json_remove(snapshot_json, '$.standing')`;
        part = after;
        yield* wake("tidewater-after-restart").pipe(
          Effect.provide(
            Layer.fresh(WakeupRunner.layer).pipe(
              Layer.provideMerge(
                Layer.merge(
                  Layer.fresh(KinSessionContext.layer).pipe(Layer.provide(presentFixtureSession)),
                  Layer.succeed(KinBoot, "new-boot"),
                ),
              ),
            ),
          ),
        );
        assert.include((yield* carryRows).at(-1), {
          sent: "fresh",
          reason: name === "older snapshot" ? "unseen" : "standing",
        });
        assert.deepStrictEqual(yield* sessions(), [1, 2]);
      }).pipe(
        Effect.provide(carryHarness({ standingParts: () => [part] })),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each([
    "same readers",
    "sensitive",
    "joined",
    "left",
    "demoted",
    "promoted",
    "widened",
    "narrowed",
    "restart",
    "off",
  ] as const)("confined room continuation: %s", (scenario) =>
    Effect.gen(function* () {
      const sql = yield* seedCarryRoom;
      yield* wake("tidewater-first", "room");
      if (scenario === "sensitive") {
        const [first] = yield* carryRows;
        yield* sensitiveShown({ orgId, wakeupId: first!.wakeupId });
      }
      switch (scenario) {
        case "joined":
          yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, access, created_at)
              VALUES (${orgId}, 'arjun', 'arjun', 'Arjun', 'member', '2026-11-26')`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
              VALUES ('room-arjun', ${orgId}, 'room', 'person', 'arjun', 'member', '2026-11-27')`;
          break;
        case "left":
          yield* sql`UPDATE kin_chat_members SET left_at = '2026-11-27' WHERE member_id = 'room-meera'`;
          break;
        case "demoted":
          yield* sql`UPDATE kin_people SET access = 'member' WHERE person_id = 'meera'`;
          break;
        case "promoted":
          yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = 'zoya'`;
          break;
        case "widened":
          yield* sql`UPDATE kin_chats SET shared_from_seq = 0 WHERE chat_id = 'room'`;
          break;
        case "narrowed":
          yield* sql`UPDATE kin_chats SET shared_from_seq = 2 WHERE chat_id = 'room'`;
          break;
        case "restart":
          yield* sql`UPDATE kin_people SET sees_money = 1 WHERE person_id = 'zoya'`;
          break;
      }
      const next = wake("tidewater-second", "room");
      if (scenario === "restart")
        yield* next.pipe(
          Effect.provide(
            Layer.fresh(WakeupRunner.layer).pipe(
              Layer.provideMerge(
                Layer.merge(
                  Layer.fresh(KinSessionContext.layer).pipe(Layer.provide(presentFixtureSession)),
                  Layer.succeed(KinBoot, "new-boot"),
                ),
              ),
            ),
          ),
        );
      else yield* next;
      const [, second] = yield* carryRows;
      if (scenario === "same readers" || scenario === "sensitive")
        assert.include(second, { reason: null, sent: "carried" });
      else if (scenario === "off") assert.include(second, { sent: "fresh" });
      else assert.include(second, { reason: "members", sent: "fresh" });
      if (scenario === "sensitive") assert.isTrue(yield* turnSensitive(orgId, second!.wakeupId));
    }).pipe(
      Effect.provide(carryHarness({ settings: { kinSessionCarry: scenario !== "off" } })),
      provideDeterministicTestRuntime,
    ),
  );

  it.effect.each([
    ["mcp__kin__list_tasks", "fresh", "standing"],
    ["ToolSearch", "carried", null],
  ] as const)("a confined room after a %s call", ([tool, sent, reason]) =>
    Effect.gen(function* () {
      yield* seedCarryRoom;
      yield* wake("tidewater-first", "room");
      yield* wake("tidewater-second", "room");
      assert.include((yield* carryRows).at(-1), { sent, reason });
    }).pipe(
      Effect.provide(carryHarness({ toolOutputs: [{ tool, output: "Invented task W-6" }] })),
      provideDeterministicTestRuntime,
    ),
  );

  // Pins J3c's restart answer: only the owner seat re-proves its saved roster before its tools
  // are listed again, so a confined chat with the same readers starts fresh after a restart.
  it.effect("after a restart a confined room has no tool-list proof and starts fresh", () => {
    let restarted = false;
    return Effect.gen(function* () {
      yield* seedCarryRoom;
      yield* wake("tidewater-first", "room");
      restarted = true;
      yield* wake("tidewater-second", "room").pipe(
        Effect.provide(
          Layer.fresh(WakeupRunner.layer).pipe(
            Layer.provideMerge(
              Layer.merge(
                Layer.fresh(KinSessionContext.layer).pipe(Layer.provide(presentFixtureSession)),
                Layer.succeed(KinBoot, "new-boot"),
              ),
            ),
          ),
        ),
      );
      const [, second] = yield* carryRows;
      assert.include(second, { reason: "tool_list", sent: "fresh" });
    }).pipe(
      Effect.provide(
        harnessWith(
          { settings: { kinSessionCarry: true } },
          Layer.mergeAll(
            KinSessionContext.layer.pipe(Layer.provide(presentFixtureSession)),
            Layer.succeed(KinBoot, "fixture-boot"),
            Layer.mock(KinAgentSessions)({
              recordToolList: () => {},
              lastToolList: () => (restarted ? null : "a".repeat(64)),
            }),
            Layer.mock(KinWorkspace)({ recipes: () => Effect.succeed([]) }),
          ),
        ),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect.each([
    "interleave",
    "join",
    "member join",
    "outside",
    "mixed",
    "steer",
    "restart",
    "legacy",
    "fallback",
  ] as const)("isolates owner chat sessions: %s", (scenario) =>
    Effect.gen(function* () {
      const hold = yield* Deferred.make<void>();
      let current: KinSessionContext["Service"] | undefined;
      let block = false;
      const steers = yield* Queue.unbounded<{ runId: string; messageId: string }>();
      yield* Effect.gen(function* () {
        current = yield* KinSessionContext;
        const sql = yield* seedCarry;
        const queue = yield* KinEventQueue.KinEventQueue;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at, team_id)
            VALUES ('private', ${orgId}, 'team_group', 'Dispatch', 0, '2026-11-26', NULL),
                   ('team', ${orgId}, 'team_group', 'Team', 0, '2026-11-26', 'team-room')`;
        const latest = carryRows.pipe(Effect.map((rows) => rows.at(-1)!));
        if (scenario === "legacy") {
          yield* (yield* ThreadLaunch.ThreadLaunchService).launch({
            commandId: CommandId.make("legacy-thread"),
            threadId: ThreadId.make("kin:legacy"),
            projectId: ProjectId.make("kin:org"),
            title: "Legacy lead",
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "system",
            creationSource: "server",
          });
          yield* sql`INSERT INTO kin_agent_threads (org_id, agent_id, thread_id, started_at)
              VALUES (${orgId}, ${agentId}, 'kin:legacy', '2026-11-26')`;
        }
        yield* wake("dispatch-1");
        const direct = yield* latest;
        yield* wake("dispatch-2", "private");
        const group = yield* latest;
        const groupRequest =
          scenario === "member join" ? carriedSend(yield* carryProjection) : undefined;
        if (scenario === "legacy") {
          assert.notEqual(direct.threadId, "kin:legacy");
          assert.notEqual(group.threadId, "kin:legacy");
          return;
        }
        if (scenario === "outside") yield* markOutside({ orgId, wakeupId: group.wakeupId }, "file");
        if (scenario === "mixed") {
          const mixed = yield* ownerSays("dispatch-mixed", "private");
          if (mixed._tag !== "chat.message") throw new Error("Expected a chat event");
          yield* queue.enqueue({
            ...mixed,
            origin: { agentId, chatId: KinChatId.make("direct") },
          });
          yield* Fiber.join(yield* run());
          const row = yield* latest;
          assert.include(row, { sent: "fresh", reason: "other_chat" });
          assert.notEqual(row.threadId, group.threadId);
          assert.notEqual(row.threadId, direct.threadId);
        }
        if (scenario === "steer") {
          assert.notEqual(direct.threadId, group.threadId);
          block = true;
          yield* queue.enqueue(yield* ownerSays("dispatch-live", "direct"));
          const threads = yield* ThreadManagement.ThreadManagementService;
          const running = yield* threads.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const fiber = yield* run();
          yield* Fiber.join(running);
          yield* queue.enqueue(yield* ownerSays("dispatch-foreign", "private"));
          yield* queue.enqueue(yield* ownerSays("dispatch-local", "direct"));
          const steer = yield* Queue.take(steers);
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(fiber);
          block = false;
          const answered = yield* latest;
          assert.include(
            answered,
            { sent: "carried", reason: null, threadId: direct.threadId },
            JSON.stringify(answered),
          );
          const events = yield* sql<{ event_id: string }>`SELECT event_id FROM kin_events
              WHERE wakeup_id = ${(yield* latest).wakeupId} ORDER BY event_id`;
          assert.deepStrictEqual(
            events.map((row) => row.event_id),
            ["dispatch-live", "dispatch-local"],
          );
          assert.include(steer.messageId, "kin-steer");
          yield* Fiber.join(yield* run());
          assert.include(yield* latest, { sent: "carried", threadId: group.threadId });
          return;
        }
        if (scenario === "fallback") {
          yield* queue.enqueue(event("dispatch-routine"));
          yield* Fiber.join(yield* run());
          assert.include(yield* latest, { sent: "carried", threadId: direct.threadId });
          yield* queue.enqueue({
            ...event("dispatch-crossed"),
            _tag: "pulse",
            factKeys: [],
            origin: { agentId, chatId: KinChatId.make("private") },
          });
          yield* Fiber.join(yield* run());
          assert.include(yield* latest, { reason: "other_chat", sent: "fresh" });
        }
        if (scenario === "restart") yield* wake("dispatch-team-before-restart", "team");
        if (scenario === "join" || scenario === "member join") {
          const chatId = KinChatId.make("private");
          const personId = KinPersonId.make(scenario === "join" ? "meera" : "zoya");
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
                VALUES ('private-new-reader', ${orgId}, ${chatId}, 'person', ${personId}, 'member', '2026-11-26')`;
              yield* recordJoin(sql, { orgId, chatId, memberId: "private-new-reader" });
              yield* onPersonJoined({ orgId, chatId, personId });
            }),
          );
        }
        const team = scenario === "restart" ? yield* latest : undefined;
        const repeat = Effect.gen(function* () {
          current = yield* KinSessionContext;
          yield* wake("dispatch-3");
          assert.include(yield* latest, { sent: "carried", threadId: direct.threadId });
          if (scenario === "interleave" || scenario === "restart") {
            yield* wake("dispatch-team", "team");
            if (team !== undefined)
              assert.include(yield* latest, { sent: "carried", threadId: team.threadId });
          }
          yield* wake("dispatch-4", "private");
          const next = yield* latest;
          if (scenario === "join" || scenario === "member join") {
            assert.include(next, { sent: "fresh", reason: "members" });
            assert.notEqual(next.threadId, group.threadId);
            if (scenario === "member join") {
              const [audience] =
                yield* sql`SELECT audience FROM kin_wakeups WHERE wakeup_id = ${next.wakeupId}`;
              assert.deepStrictEqual(audience, { audience: "shared" });
              const [old] = yield* sql<{
                ended_at: string | null;
              }>`SELECT ended_at FROM kin_agent_threads WHERE thread_id = ${group.threadId}`;
              assert.isString(old?.ended_at);
              const request = carriedSend(yield* carryProjection);
              assert.include(groupRequest!.text, "Invented owner-only dispatch rule.");
              assert.notInclude(request.text, "Invented owner-only dispatch rule.");
              assert.notInclude(request.text, CARRIED_TURN_NOTE);
              assert.notEqual(request.run.providerThreadId, groupRequest!.run.providerThreadId);
              return;
            }
            yield* sql`UPDATE kin_chat_members SET left_at = '2026-11-29' WHERE member_id = 'private-new-reader'`;
            yield* wake("dispatch-after-leave", "private");
            assert.notEqual((yield* latest).threadId, group.threadId);
            return;
          }
          assert.include(next, {
            threadId: group.threadId,
            sent: scenario === "outside" ? "fresh" : "carried",
            reason: scenario === "outside" ? "marked" : null,
          });
          yield* wake("dispatch-5");
          assert.include(yield* latest, { sent: "carried", threadId: direct.threadId });
        });
        if (scenario === "join" || scenario === "restart")
          yield* repeat.pipe(
            Effect.provide(
              Layer.fresh(WakeupRunner.layer).pipe(
                Layer.provideMerge(
                  Layer.merge(
                    Layer.fresh(KinSessionContext.layer).pipe(Layer.provide(presentFixtureSession)),
                    Layer.succeed(KinBoot, "owner-chat-restart"),
                  ),
                ),
              ),
            ),
          );
        else yield* repeat;
        assert.notEqual(direct.threadId, group.threadId);
        if (scenario === "interleave") {
          const saved = yield* sql<{
            chat_id: string;
            native_session_id: string;
            audience: string | null;
          }>`
              SELECT chat_id, native_session_id, json_extract(snapshot_json, '$.audience') AS audience FROM kin_session_seen ORDER BY chat_id`;
          assert.deepStrictEqual(
            saved.map(({ chat_id }) => chat_id),
            ["direct", "private", "team"],
          );
          assert.lengthOf(new Set(saved.map(({ native_session_id }) => native_session_id)), 3);
          assert.isString(saved[1]?.audience);
          assert.isString(saved[2]?.audience);
        }
      }).pipe(
        Effect.provide(
          carryHarness({
            ...(scenario === "member join"
              ? { includeRulebook: true, standingRules: () => "Invented owner-only dispatch rule." }
              : {}),
            beforeTurn: ({ threadId }) => readCarryHook(threadId, current).pipe(Effect.asVoid),
            providerSteers: steers,
            holdRunning: () => (block ? hold : undefined),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "an in-flight ask above a returning reader’s floor is answered once on a fresh session",
    () =>
      Effect.gen(function* () {
        const hold = yield* Deferred.make<void>();
        const privateRule = "Invented owner-only dispatch rule.";
        const reply = "The dispatch plan is ready.";
        yield* Effect.gen(function* () {
          const sql = yield* seedCarry;
          const queue = yield* KinEventQueue.KinEventQueue;
          const chats = yield* ChatService.KinChatService;
          const chatId = KinChatId.make("private");
          const identity = yield* KinIdentity.KinIdentity;
          const owner = { _tag: "person" as const, orgId, personId: KinPersonId.make("owner") };
          const meera = KinPersonId.make("meera");
          const ownerSession = {
            sessionId: AuthSessionId.make("owner-fixture"),
            subject: "browser",
            method: "browser-session-cookie" as const,
            scopes: AuthStandardClientScopes,
          };
          const people = yield* People.make.pipe(
            Effect.provideService(KinIdentity.KinIdentity, {
              ...identity,
              owner,
              resolve: () => Effect.succeed([owner]),
            }),
            Effect.provide(
              Layer.merge(
                ChatHub.layer,
                Layer.mock(SessionStore)({
                  cookieName: "fixture-session",
                  legacyCookieName: undefined,
                  issue: (input) =>
                    Effect.succeed({
                      sessionId: AuthSessionId.make("returning-device"),
                      token: "fixture-token",
                      method: "bearer-access-token",
                      client: {
                        ...input?.client,
                        deviceType: input?.client?.deviceType ?? "mobile",
                      },
                      scopes: input?.scopes ?? [],
                      expiresAt: DateTime.makeUnsafe(Date.UTC(2027, 0, 1)),
                    }),
                  revoke: () => Effect.succeed(true),
                }),
              ),
            ),
          );
          yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
          VALUES ('private', ${orgId}, 'team_group', 'Dispatch', 0, '2026-11-26')`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
            person_id, role, joined_at) VALUES ('private-owner', ${orgId}, ${chatId},
            'person', ${owner.personId}, 'owner', '2026-11-26')`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
            agent_id, role, joined_at) VALUES ('private-lead', ${orgId}, ${chatId},
            'agent', ${agentId}, 'member', '2026-11-26')`;
          const say = (clientMessageId: string, body = "Invented dispatch question.") =>
            chats.send(owner, { chatId, body, clientMessageId });
          yield* say("dispatch-before-removal");
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
          VALUES ('private-meera', ${orgId}, 'private', 'person', ${meera}, 'member', '2026-11-26')`;
          yield* recordJoin(sql, { orgId, chatId: "private", memberId: "private-meera" });
          yield* people.removeAccess(ownerSession, { orgId, personId: meera });
          for (const id of ["dispatch-owner-alone", "dispatch-owner-continued"]) {
            yield* queue.enqueue(wakeEvent(yield* say(id), agentId, undefined));
            yield* Fiber.join(yield* run());
          }
          const prior = (yield* carryRows).at(-1)!;
          assert.include(prior, { sent: "carried" });

          const ask = yield* say("dispatch-in-flight");
          const event = wakeEvent(ask, agentId, undefined);
          yield* queue.enqueue(event);
          const threads = yield* ThreadManagement.ThreadManagementService;
          const running = yield* threads.streamDomainEvents.pipe(
            Stream.filter(
              (update) =>
                update.type === "provider-turn.updated" && update.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const active = yield* run();
          yield* Fiber.join(running);
          const inflight = (yield* carryRows).at(-1)!;
          assert.include(inflight, {
            sent: "carried",
            status: "running",
            threadId: prior.threadId,
          });
          const invite = yield* people.createInvite(ownerSession, {
            orgId,
            displayName: "Meera",
            personId: meera,
          });
          yield* people.accept({ secret: invite.secret });
          const history = yield* chats.history(
            { ...owner, personId: meera },
            { chatId, beforeSeq: ask.seq + 1, limit: 1 },
          );
          assert.deepStrictEqual(
            history.messages.map(({ messageId }) => messageId),
            [ask.messageId],
          );
          const [fenced] = yield* sql<{ ended_at: string | null; aborted_at: number | null }>`
          SELECT t.ended_at, w.aborted_at FROM kin_wakeups w JOIN kin_agent_threads t USING (org_id, agent_id, thread_id)
          WHERE w.org_id = ${orgId} AND w.wakeup_id = ${inflight.wakeupId}`;
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(active);
          assert.isString(fenced?.ended_at);
          assert.isNumber(fenced?.aborted_at);
          assert.include((yield* carryRows).at(-1), { status: "released" });
          const eventState = sql`SELECT state, wakeup_id, replied_at IS NOT NULL AS replied
            FROM kin_events WHERE org_id = ${orgId} AND event_id = ${event.eventId}`;
          assert.deepStrictEqual(yield* eventState, [
            { state: "queued", wakeup_id: null, replied: 0 },
          ]);
          yield* Fiber.join(yield* run());
          const next = (yield* carryRows).at(-1)!;
          assert.include(next, { sent: "fresh", reason: "members", status: "completed" });
          assert.notEqual(next.threadId, prior.threadId);
          assert.notInclude(carriedSend(yield* carryProjection).text, privateRule);
          assert.notInclude(carriedSend(yield* carryProjection).text, CARRIED_TURN_NOTE);
          assert.deepStrictEqual(yield* eventState, [
            { state: "done", wakeup_id: next.wakeupId, replied: 1 },
          ]);
          assert.deepStrictEqual(
            yield* sql`SELECT author_kind, body, source_wakeup_id FROM kin_messages
              WHERE org_id = ${orgId} AND chat_id = ${chatId} AND seq > ${ask.seq} ORDER BY seq`,
            [{ author_kind: "agent", body: reply, source_wakeup_id: next.wakeupId }],
          );
        }).pipe(
          Effect.provide(
            harnessWith(
              {
                settings: { kinSessionCarry: true, kinSessionFork: true },
                beforeTurn: ({ threadId }) => readCarryHook(threadId).pipe(Effect.asVoid),
                holdRunning: (ordinal) => (ordinal === 3 ? hold : undefined),
                includeRulebook: true,
                standingRules: () => privateRule,
                replyText: reply,
              },
              Layer.merge(carryServices(), ReplyBridge.layer.pipe(Layer.provideMerge(chatLayers))),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("a task from an ended owner group reports direct without adopting the old run", () =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("dispatch-direct");
        const direct = (yield* carryRows).at(-1)!;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
          VALUES ('private', ${orgId}, 'team_group', 'Dispatch', 0, '2026-11-26')`;
        yield* wake("dispatch-group", "private");
        const asked = yield* carryProjection;
        const task = yield* taskNotice(asked.thread.id, asked.runs[0]!, "dispatch");
        yield* sql`UPDATE kin_agent_threads SET ended_at = '2026-11-29' WHERE thread_id = ${asked.thread.id}`;
        const lane = yield* TaskWake.taskChat(asked.thread.id);
        assert.strictEqual(lane?.chatId, "direct");
        const { run: notice, message } = yield* task.dispatch;
        yield* (yield* TaskWake.make).enqueue(message);
        yield* Fiber.join(yield* run());
        yield* Deferred.succeed(held, undefined);
        const last = (yield* carryRows).at(-1)!;
        assert.include(last, { sent: "fresh", reason: "other_chat" });
        assert.notEqual(last.threadId, asked.thread.id);
        assert.notEqual(last.threadId, direct.threadId);
        const [answer] = yield* sql`SELECT w.run_id, json_extract(e.json, '$.chatId') AS chat
          FROM kin_wakeups w JOIN kin_events e USING (org_id, wakeup_id)
          WHERE w.wakeup_id = ${last.wakeupId}`;
        assert.strictEqual(answer?.["chat"], "direct");
        assert.isString(answer?.["run_id"]);
        assert.notEqual(answer?.["run_id"], notice.id);
      }).pipe(
        Effect.provide(
          carryHarness({
            holdRunning: (ordinal) => (ordinal === 2 ? held : undefined),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  const forkPrefix = "kin:owner-fork:";
  const forkEvent = (id: string) => ({
    ...event(id),
    _tag: "github" as const,
    deliveryId: id,
    eventName: "push",
    repo: "invented/dispatch",
    summary: "SENTINEL-JUNIPER-7731",
  });
  const outsideFixture = () => {
    let sql: SqlClient.SqlClient;
    const prepare: Memory.Memory["Service"]["prepareWakeup"] = (orgId, wakeupId) =>
      Effect.gen(function* () {
        if (wakeupId !== undefined) {
          const claimed = yield* sql<{
            eventId: string;
            tag: string;
          }>`SELECT event_id AS "eventId", tag
            FROM kin_events WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
          yield* inheritOutside({
            orgId,
            wakeupId,
            eventIds: claimed.map(({ eventId }) => eventId),
            shows: claimed.some(({ tag }) => tag === "github") ? "github" : undefined,
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        }
        return { head: "abc", indexAsOf: DateTime.makeUnsafe(0), read: "/private/tmp" };
      }).pipe(Effect.orDie);
    return {
      prepare,
      use: (database: SqlClient.SqlClient) => {
        sql = database;
      },
    };
  };

  it.effect(
    "an outside-marked owner wake forks the clean session and leaves it carried for the next chat turn",
    () => {
      const fixture = outsideFixture();
      const notes = new Map<ThreadId, string>();
      const sources = new Map<ThreadId, string | undefined>();
      let sessions: KinSessionContext["Service"];
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        sessions = yield* KinSessionContext;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
        VALUES ('direct-lead', ${orgId}, 'direct', 'agent', ${agentId}, 'member', '2026-11-26')`;
        yield* wake("clean");
        const [clean] = yield* carryRows;
        const cleanKey = { orgId, agentId, threadId: clean!.threadId };
        const cleanSeen = yield* sessions.previous(cleanKey);
        assert.isDefined(cleanSeen);
        const queue = yield* KinEventQueue.KinEventQueue;
        yield* queue.enqueue(forkEvent("outside-one"));
        yield* Fiber.join(yield* run());
        const fork = (yield* carryRows).at(-1)!;
        assert.isTrue(fork.threadId.startsWith(forkPrefix));
        assert.include(fork, { sent: "fork", carriedFrom: clean!.threadId, outsideAtBuild: 1 });
        assert.strictEqual(sources.get(fork.threadId), cleanSeen?.nativeSessionId);
        assert.deepEqual(yield* sessions.previous(cleanKey), cleanSeen);
        assert.isTrue(yield* outsideRead({ orgId, wakeupId: fork.wakeupId }));
        const own = yield* carryProjection;
        assert.include(carriedSend(own).text, "SENTINEL-JUNIPER-7731");
        assert.isTrue(
          own.turnItems.some(
            (item) => item.type === "dynamic_tool" && item.output === "SENTINEL-JUNIPER-7731",
          ),
        );
        const posted = "I summarized the dispatch change.";
        yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, change_seq, author_kind,
        author_agent_id, author_thread_id, author_owner_person_id, author_member_id, source_wakeup_id,
        author_role, kind, body, mentions_json, status, created_at)
        SELECT 'fork-post', ${orgId}, 'direct', MAX(seq) + 1, MAX(change_seq) + 1, 'agent',
          ${agentId}, ${fork.threadId}, 'owner', 'direct-lead', ${fork.wakeupId},
          'member', 'text', ${posted}, '[]', 'posted', '2026-11-26'
        FROM kin_messages WHERE chat_id = 'direct'`;
        yield* sql`UPDATE kin_chats SET last_seq = (SELECT MAX(seq) FROM kin_messages WHERE chat_id = 'direct')
        WHERE chat_id = 'direct'`;
        assert.deepEqual(yield* sql`SELECT thread_id FROM kin_leads`, [
          { thread_id: clean!.threadId },
        ]);
        yield* queue.enqueue(forkEvent("outside-two"));
        yield* Fiber.join(yield* run());
        const nextFork = (yield* carryRows).at(-1)!;
        assert.include(
          nextFork,
          { sent: "fork", carriedFrom: clean!.threadId },
          JSON.stringify(nextFork),
        );
        assert.notEqual(nextFork.threadId, fork.threadId);
        assert.deepStrictEqual(yield* sql`SELECT thread_id FROM kin_session_seen`, [
          { thread_id: clean!.threadId },
        ]);
        const ended = yield* sql<{
          ended: number;
        }>`SELECT ended_at IS NOT NULL AS ended FROM kin_agent_threads
        WHERE thread_id IN (${fork.threadId}, ${nextFork.threadId})`;
        assert.deepStrictEqual(ended, [{ ended: 1 }, { ended: 1 }]);
        yield* wake("clean-next");
        const next = (yield* carryRows).at(-1)!;
        assert.include(next, { sent: "carried", threadId: clean!.threadId });
        assert.include(notes.get(clean!.threadId), posted);
        assert.notInclude(notes.get(clean!.threadId), "SENTINEL-JUNIPER-7731");
        assert.notInclude(carriedSend(yield* carryProjection).text, "SENTINEL-JUNIPER-7731");
        assert.notInclude(
          JSON.stringify(yield* sessions.previous(cleanKey)),
          "SENTINEL-JUNIPER-7731",
        );
        assert.isUndefined(sessions.forThread(clean!.threadId));
        assert.isFalse(yield* outsideRead({ orgId, wakeupId: next.wakeupId }));
      }).pipe(
        Effect.provide(
          carryHarness({
            prepare: fixture.prepare,
            recentChat: true,
            turnText: (input) => input.events.find((entry) => entry._tag === "github")?.summary,
            toolOutputs: (id) =>
              id.startsWith(forkPrefix)
                ? [{ tool: "kin_github_diff", output: "SENTINEL-JUNIPER-7731" }]
                : [],
            beforeTurn: ({ threadId }) =>
              Effect.gen(function* () {
                sources.set(threadId, sessions.disposable(threadId)?.source);
                notes.set(threadId, yield* readCarryHook(threadId, sessions));
              }),
          }),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each([
    ["cold large", "cold_large", 10_000],
    ["already marked", "marked", 10_000],
    ["membership changed", "members", 10_000],
    ["right at the fork bound", null, 120_000],
  ] as const)(
    "an outside wake against a %s clean session uses the right disposable mode",
    ([scenario, reason, tokens]) => {
      const fixture = outsideFixture();
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET context_tokens = ${tokens}, cache_measurement = '{"read":500,"written":0}'
        WHERE wakeup_id = ${clean!.wakeupId}`;
        if (scenario === "cold large") yield* TestClock.adjust(WARM_SESSION_MS + 1);
        if (scenario === "already marked")
          yield* markOutside({ orgId, wakeupId: clean!.wakeupId }, "file");
        if (scenario === "membership changed")
          yield* sql`UPDATE kin_chat_members SET joined_at = '2026-11-30'
          WHERE chat_id = 'direct' AND member_id = 'direct-owner'`;
        const existing = yield* sql`SELECT * FROM kin_session_seen`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
        yield* Fiber.join(yield* run());
        const last = (yield* carryRows).at(-1)!;
        assert.isTrue(last.threadId.startsWith(forkPrefix));
        assert.include(last, {
          sent: reason === null ? "fork" : "fresh",
          reason,
          throwaway: reason === null ? null : 1,
        });
        assert.deepEqual(yield* sql`SELECT * FROM kin_session_seen`, existing);
        assert.strictEqual(
          yield* outsideRead({ orgId, wakeupId: clean!.wakeupId }),
          scenario === "already marked",
        );
        assert.strictEqual(
          carriedSend(yield* carryProjection).text,
          reason === null ? "Tidewater message" : "Wake up",
        );
      }).pipe(
        Effect.provide(
          carryHarness({
            prepare: fixture.prepare,
            beforeTurn: ({ threadId }) =>
              Effect.gen(function* () {
                // The dedicated isolation case exercises the SDK hook with the runner's context.
                if (!threadId.startsWith(forkPrefix)) yield* readCarryHook(threadId);
              }),
          }),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each([
    ["over the fork bound", 120_001],
    ["without a native id", 10_000],
  ] as const)(
    "an outside wake whose fork would cost more than carrying takes today's road: %s",
    ([scenario, tokens]) => {
      const fixture = outsideFixture();
      const road = Effect.fn("test.road")(function* (fork: boolean) {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET context_tokens = ${tokens}, cache_measurement = '{"read":500,"written":0}'
          WHERE wakeup_id = ${clean!.wakeupId}`;
        if (scenario === "without a native id")
          yield* sql`UPDATE kin_session_seen SET native_session_id = ''`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
        yield* Fiber.join(yield* run());
        const outside = (yield* carryRows).at(-1)!;
        const sent = carriedSend(yield* carryProjection);
        yield* wake("clean-next");
        const next = (yield* carryRows).at(-1)!;
        return {
          fork,
          outside: {
            onClean: outside.threadId === clean!.threadId,
            sent: outside.sent,
            reason: outside.reason,
            throwaway: outside.throwaway,
            text: sent.text,
            fresh: sent.run.freshContext,
          },
          next: {
            onClean: next.threadId === clean!.threadId,
            sent: next.sent,
            reason: next.reason,
          },
        };
      });
      const withFork = (fork: boolean) =>
        road(fork).pipe(
          Effect.provide(
            carryHarness({
              prepare: fixture.prepare,
              settings: { kinSessionFork: fork },
              beforeTurn: ({ threadId }) => readCarryHook(threadId).pipe(Effect.asVoid),
            }),
          ),
          provideDeterministicTestRuntime,
        );
      return Effect.gen(function* () {
        const today = yield* withFork(false);
        const forked = yield* withFork(true);
        // The same wake costs exactly what it costs today: the same session, send and reset.
        assert.deepStrictEqual({ ...forked, fork: false }, today);
        assert.include(today.outside, { onClean: true, sent: "carried", throwaway: null });
        assert.include(today.next, { onClean: true, sent: "fresh", reason: "marked" });
      });
    },
  );

  it.effect("a fresh wake that refuses a marked parent takes none of its outside stamps", () => {
    const fixture = outsideFixture();
    const road = (fork: boolean) =>
      Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* markOutside({ orgId, wakeupId: clean!.wakeupId }, "web:invented-host.example");
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
        yield* Fiber.join(yield* run());
        const outside = (yield* carryRows).at(-1)!;
        return {
          fork: outside.threadId.startsWith(forkPrefix),
          sent: outside.sent,
          reason: outside.reason,
          stamp: yield* outsideStamp({ orgId, wakeupId: outside.wakeupId }),
        };
      }).pipe(
        Effect.provide(
          carryHarness({ prepare: fixture.prepare, settings: { kinSessionFork: fork } }),
        ),
        provideDeterministicTestRuntime,
      );
    return Effect.gen(function* () {
      const today = yield* road(false);
      const forked = yield* road(true);
      assert.include(forked, { fork: true, sent: "fresh", reason: "marked" });
      // Its own outside read stays; the refused parent's source does not ride along.
      assert.strictEqual(forked.stamp, today.stamp);
      assert.notInclude(forked.stamp, "invented-host.example");
    });
  });

  it.effect("two outside wakes after a saved summary send it no more often than today", () => {
    const fixture = outsideFixture();
    const road = (fork: boolean) =>
      Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("clean-with-summary");
        yield* sql`UPDATE kin_session_seen SET summary = 'Invented safe same-chat summary', summary_at = 1`;
        const sends = [];
        for (const id of ["outside-one", "outside-two"]) {
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent(id));
          yield* Fiber.join(yield* run());
          const row = (yield* carryRows).at(-1)!;
          const send = carriedSend(yield* carryProjection);
          sends.push({ sent: row.sent, reason: row.reason, text: send.text });
        }
        return sends;
      }).pipe(
        Effect.provide(
          carryHarness({ prepare: fixture.prepare, settings: { kinSessionFork: fork } }),
        ),
        provideDeterministicTestRuntime,
      );
    return Effect.gen(function* () {
      const today = yield* road(false);
      assert.deepStrictEqual(yield* road(true), today);
      assert.include(today[0]?.text, "Invented safe same-chat summary");
      assert.notInclude(today[1]?.text, "Invented safe same-chat summary");
    });
  });

  it.effect(
    "after a forked outside wake, idle compaction and the next wake cost no more than today",
    () => {
      const fixture = outsideFixture();
      const road = (fork: boolean) => {
        let sessions: KinSessionContext["Service"];
        return Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          sessions = yield* KinSessionContext;
          yield* wake("tidewater-first");
          yield* wake("tidewater-work");
          const [first] = yield* carryRows;
          yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
            WHERE wakeup_id = ${first!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
          yield* Fiber.join(yield* run());
          const outside = (yield* carryRows).at(-1)!;
          // A real copy, not a throwaway fresh.
          if (fork) assert.strictEqual(outside.sent, "fork");
          // Whichever turn the chat's saved session now names is the one compaction may summarize.
          const fingerprint = "fixed-part";
          const [seen] = yield* sql<{ wakeupId: string }>`SELECT wakeup_id AS "wakeupId"
            FROM kin_session_seen`;
          const [latest] = yield* sql<{ last: number }>`SELECT last_request_at AS last
            FROM kin_wakeups WHERE wakeup_id = ${seen!.wakeupId}`;
          yield* sql`INSERT INTO kin_cache_parts VALUES (${fingerprint}, ${orgId}, 'owner', ${agentId},
            ${selection.model}, ${latest!.last}, ${latest!.last})`;
          yield* sql`UPDATE kin_wakeups SET context_tokens = 46000, cache_part = ${fingerprint}
            WHERE wakeup_id = ${seen!.wakeupId}`;
          yield* TestClock.adjust("52 minutes");
          let requests = 0;
          const compact = SessionCompaction.check({
            now: Clock.currentTimeMillis,
            settings: (yield* ServerSettings.ServerSettingsService).getSettings,
            roster: () => "a".repeat(64),
            request: Effect.fn("test.compact")(function* (_candidate, _session, stillDue) {
              assert.isTrue(yield* stillDue);
              requests++;
              return {
                status: "completed" as const,
                summary: "PROBE-SUMMARY dispatch has an open rate question.",
                usage: { read: 46000, written: 34, input: 5, output: 310, cost: 0.012 },
              };
            }),
          });
          yield* compact;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-two"));
          yield* Fiber.join(yield* run());
          const second = (yield* carryRows).at(-1)!;
          return {
            forked: outside.threadId.startsWith(forkPrefix),
            compactions: requests,
            second: {
              sent: second.sent,
              summary: carriedSend(yield* carryProjection).text?.includes("PROBE-SUMMARY") ?? false,
            },
          };
        }).pipe(
          Effect.provide(
            carryHarness({
              prepare: fixture.prepare,
              settings: { kinSessionFork: fork, kinSessionUpkeep: true },
              toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
              beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
            }),
          ),
          provideDeterministicTestRuntime,
        );
      };
      return Effect.gen(function* () {
        const today = yield* road(false);
        const forked = yield* road(true);
        assert.isFalse(today.forked);
        assert.isTrue(forked.forked);
        // Same events: X may not add a maintenance request, nor a summary to the next send. The
        // next send is today's, or a copy of the still-warm parent, which reads what today writes.
        assert.strictEqual(forked.compactions, today.compactions);
        assert.strictEqual(forked.second.summary, today.second.summary);
        assert.include([today.second.sent, "fork"], forked.second.sent);
      });
    },
  );

  it.effect(
    "a copy that ends while compaction works another chat leaves its parent unsummarized",
    () => {
      const fixture = outsideFixture();
      const road = (fork: boolean) => {
        let sessions: KinSessionContext["Service"];
        return Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          sessions = yield* KinSessionContext;
          yield* wake("other-first", "other-direct");
          yield* wake("other-work", "other-direct");
          yield* wake("tidewater-first");
          yield* wake("tidewater-work");
          // The fixture's provider reports each carried turn as a miss; these read warm.
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          const rows = yield* carryRows;
          for (const start of [rows[0]!, rows[2]!])
            yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
              WHERE wakeup_id = ${start.wakeupId}`;
          const seen = yield* sql<{ wakeupId: string; threadId: string }>`SELECT
            wakeup_id AS "wakeupId", thread_id AS "threadId" FROM kin_session_seen ORDER BY thread_id`;
          assert.lengthOf(seen, 2);
          for (const [index, one] of seen.entries()) {
            const part = `part-${index}`;
            const [latest] = yield* sql<{ last: number }>`SELECT last_request_at AS last
              FROM kin_wakeups WHERE wakeup_id = ${one.wakeupId}`;
            yield* sql`INSERT INTO kin_cache_parts VALUES (${part}, ${orgId}, 'owner', ${agentId},
              ${selection.model}, ${latest!.last}, ${latest!.last})`;
            yield* sql`UPDATE kin_wakeups SET context_tokens = 46000, cache_part = ${part}
              WHERE wakeup_id = ${one.wakeupId}`;
          }
          const directThread = rows[3]!.threadId;
          const services = yield* Effect.context<
            KinEventQueue.KinEventQueue | WakeupRunner.WakeupRunner
          >();
          yield* TestClock.adjust("52 minutes");
          const requests: Array<string> = [];
          yield* SessionCompaction.check({
            now: Clock.currentTimeMillis,
            settings: (yield* ServerSettings.ServerSettingsService).getSettings,
            roster: () => "a".repeat(64),
            request: Effect.fn("test.compact")(function* (candidate, _session, stillDue) {
              if (!(yield* stillDue)) return { status: "skipped" as const };
              requests.push(candidate.threadId === directThread ? "direct" : "other");
              // While another chat's compaction is in flight, an outside wake runs for this one.
              if (candidate.threadId !== directThread)
                yield* Effect.gen(function* () {
                  yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
                  yield* Fiber.join(yield* run());
                }).pipe(Effect.provideContext(services), Effect.orDie);
              return {
                status: "completed" as const,
                summary: "PROBE-SUMMARY dispatch has an open rate question.",
                usage: { read: 46000, written: 34, input: 5, output: 310, cost: 0.012 },
              };
            }),
          });
          const all = yield* carryRows;
          if (fork)
            assert.include(
              all.find((one) => one.threadId?.startsWith(forkPrefix)),
              { sent: "fork" },
            );
          const outside = all.findLast((one) => one.threadId !== null)!;
          return { forked: outside.threadId.startsWith(forkPrefix), requests, all };
        }).pipe(
          Effect.provide(
            carryHarness({
              prepare: fixture.prepare,
              settings: { kinSessionFork: fork, kinSessionUpkeep: true },
              toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
              beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
            }),
          ),
          provideDeterministicTestRuntime,
        );
      };
      return Effect.gen(function* () {
        const today = yield* road(false);
        const forked = yield* road(true);
        assert.isFalse(today.forked);
        assert.isTrue(forked.forked, JSON.stringify(forked.all));
        assert.deepStrictEqual(forked.requests, today.requests);
      });
    },
  );

  it.effect.each(["a person's wake", "an outside wake"] as const)(
    "%s hours after a forked outside wake costs no more than today",
    (late) => {
      const fixture = outsideFixture();
      const road = (fork: boolean) => {
        let sessions: KinSessionContext["Service"];
        return Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          sessions = yield* KinSessionContext;
          yield* wake("tidewater-first");
          yield* wake("tidewater-work");
          const [first, work] = yield* carryRows;
          // A small conversation: 3,000 tokens past the session's first request.
          yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
            WHERE wakeup_id = ${first!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET context_tokens = 36000 WHERE wakeup_id = ${work!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
          yield* Fiber.join(yield* run());
          const outside = (yield* carryRows).at(-1)!;
          if (fork) assert.strictEqual(outside.sent, "fork");
          yield* sql`UPDATE kin_wakeups SET context_tokens = 36000 WHERE wakeup_id = ${outside.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          yield* TestClock.adjust("2 hours");
          if (late === "a person's wake") yield* wake("tidewater-later");
          else {
            yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-later"));
            yield* Fiber.join(yield* run());
          }
          const later = (yield* carryRows).at(-1)!;
          return {
            forked: outside.threadId.startsWith(forkPrefix),
            later: { sent: later.sent, reason: later.reason, gapMs: later.gapMs },
          };
        }).pipe(
          Effect.provide(
            carryHarness({
              prepare: fixture.prepare,
              settings: { kinSessionFork: fork },
              toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
              beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
            }),
          ),
          provideDeterministicTestRuntime,
        );
      };
      return Effect.gen(function* () {
        const today = yield* road(false);
        const forked = yield* road(true);
        assert.isFalse(today.forked);
        assert.isTrue(forked.forked);
        // Today the outside read resets the chat, so the late turn sends the fresh briefing. A cold
        // carry re-writes that briefing plus the whole old conversation, which today never sends.
        assert.strictEqual(forked.later.sent, today.later.sent, JSON.stringify({ today, forked }));
      });
    },
  );

  it.effect(
    "a clean turn on the parent after a forked outside wake restores idle compaction",
    () => {
      const fixture = outsideFixture();
      let sessions: KinSessionContext["Service"];
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        sessions = yield* KinSessionContext;
        yield* wake("tidewater-first");
        yield* wake("tidewater-work");
        const [first] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
          WHERE wakeup_id = ${first!.wakeupId}`;
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
        yield* Fiber.join(yield* run());
        assert.include(
          (yield* carryRows).at(-1)!,
          { sent: "fork" },
          JSON.stringify(yield* carryRows),
        );
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
        yield* wake("tidewater-after");
        const after = (yield* carryRows).at(-1)!;
        assert.strictEqual(after.sent, "carried", JSON.stringify(yield* carryRows));
        const [seen] = yield* sql<{ wakeupId: string }>`SELECT wakeup_id AS "wakeupId"
          FROM kin_session_seen`;
        assert.strictEqual(seen!.wakeupId, after.wakeupId);
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
        const [latest] = yield* sql<{ last: number }>`SELECT last_request_at AS last
          FROM kin_wakeups WHERE wakeup_id = ${seen!.wakeupId}`;
        yield* sql`INSERT INTO kin_cache_parts VALUES ('fixed-part', ${orgId}, 'owner', ${agentId},
          ${selection.model}, ${latest!.last}, ${latest!.last})`;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 46000, cache_part = 'fixed-part'
          WHERE wakeup_id = ${seen!.wakeupId}`;
        yield* TestClock.adjust("52 minutes");
        let requests = 0;
        yield* SessionCompaction.check({
          now: Clock.currentTimeMillis,
          settings: (yield* ServerSettings.ServerSettingsService).getSettings,
          roster: () => "a".repeat(64),
          request: Effect.fn("test.compact")(function* (_candidate, _session, stillDue) {
            assert.isTrue(yield* stillDue);
            requests++;
            return {
              status: "completed" as const,
              summary: "PROBE-SUMMARY dispatch has an open rate question.",
              usage: { read: 46000, written: 34, input: 5, output: 310, cost: 0.012 },
            };
          }),
        });
        assert.strictEqual(requests, 1);
      }).pipe(
        Effect.provide(
          carryHarness({
            prepare: fixture.prepare,
            settings: { kinSessionFork: true, kinSessionUpkeep: true },
            toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
            beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
          }),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect(
    "a summary written while an outside wake waits for the chat goes out no more often than today",
    () => {
      const fixture = outsideFixture();
      const road = (fork: boolean) => {
        let sessions: KinSessionContext["Service"];
        let waiting: Deferred.Deferred<void> | undefined;
        // The real session context; its lock tells the probe when a wake starts waiting for the chat.
        const context = Layer.effect(
          KinSessionContext,
          KinSessionContext.pipe(
            Effect.map((ctx) => ({
              ...ctx,
              withMaintenance: <A, E, R>(thread: ThreadId, effect: Effect.Effect<A, E, R>) =>
                waiting === undefined
                  ? ctx.withMaintenance(thread, effect)
                  : Deferred.succeed(waiting, undefined).pipe(
                      Effect.andThen(ctx.withMaintenance(thread, effect)),
                    ),
            })),
          ),
        ).pipe(Layer.provide(KinSessionContext.layer), Layer.provide(presentFixtureSession));
        const text = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const projection =
              yield* (yield* ThreadManagement.ThreadManagementService).getThreadProjection(
                threadId,
              );
            return carriedSend(projection).text ?? "";
          });
        return Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          sessions = yield* KinSessionContext;
          yield* wake("tidewater-first");
          yield* wake("tidewater-work");
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          const [first] = yield* carryRows;
          yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
            WHERE wakeup_id = ${first!.wakeupId}`;
          const [seen] = yield* sql<{ wakeupId: string }>`SELECT wakeup_id AS "wakeupId"
            FROM kin_session_seen`;
          const [latest] = yield* sql<{ last: number }>`SELECT last_request_at AS last
            FROM kin_wakeups WHERE wakeup_id = ${seen!.wakeupId}`;
          yield* sql`INSERT INTO kin_cache_parts VALUES ('fixed-part', ${orgId}, 'owner', ${agentId},
            ${selection.model}, ${latest!.last}, ${latest!.last})`;
          yield* sql`UPDATE kin_wakeups SET context_tokens = 46000, cache_part = 'fixed-part'
            WHERE wakeup_id = ${seen!.wakeupId}`;
          const services = yield* Effect.context<
            KinEventQueue.KinEventQueue | WakeupRunner.WakeupRunner
          >();
          yield* TestClock.adjust("52 minutes");
          let joinOutside: Effect.Effect<void> = Effect.void;
          let requests = 0;
          yield* SessionCompaction.check({
            now: Clock.currentTimeMillis,
            settings: (yield* ServerSettings.ServerSettingsService).getSettings,
            roster: () => "a".repeat(64),
            request: Effect.fn("test.compact")(function* (_candidate, _session, stillDue) {
              if (!(yield* stillDue)) return { status: "skipped" as const };
              requests++;
              // The request is in flight: an outside wake is claimed, picks its road, then waits
              // for the chat's lock, which compaction holds until it has saved the summary.
              const reached = yield* Deferred.make<void>();
              waiting = reached;
              const outside = yield* Effect.gen(function* () {
                yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
                return yield* run();
              }).pipe(Effect.provideContext(services), Effect.orDie);
              joinOutside = Fiber.join(outside).pipe(Effect.asVoid, Effect.orDie);
              yield* Deferred.await(reached);
              waiting = undefined;
              return {
                status: "completed" as const,
                summary: "PROBE-SUMMARY dispatch has an open rate question.",
                usage: { read: 46000, written: 34, input: 5, output: 310, cost: 0.012 },
              };
            }),
          });
          yield* joinOutside;
          const outsideRow = (yield* carryRows).findLast((one) => one.threadId !== null)!;
          const outsideText = yield* text(outsideRow.threadId);
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          yield* TestClock.adjust("2 minutes");
          yield* wake("tidewater-after");
          const nextRow = (yield* carryRows).findLast((one) => one.threadId !== null)!;
          const nextText = yield* text(nextRow.threadId);
          return {
            requests,
            forked: outsideRow.threadId.startsWith(forkPrefix),
            outside: {
              sent: outsideRow.sent,
              reason: outsideRow.reason,
              summary: outsideText.includes("PROBE-SUMMARY"),
            },
            next: {
              sent: nextRow.sent,
              reason: nextRow.reason,
              summary: nextText.includes("PROBE-SUMMARY"),
            },
          };
        }).pipe(
          Effect.provide(
            harnessWith(
              {
                prepare: fixture.prepare,
                settings: { kinSessionCarry: true, kinSessionFork: fork, kinSessionUpkeep: true },
                toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
                beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
              },
              Layer.mergeAll(
                context,
                Layer.succeed(KinBoot, "fixture-boot"),
                Layer.mock(KinAgentSessions)({
                  recordToolList: () => {},
                  lastToolList: () => "a".repeat(64),
                }),
                Layer.mock(KinWorkspace)({ recipes: () => Effect.succeed([]) }),
              ),
            ),
          ),
          provideDeterministicTestRuntime,
        );
      };
      return Effect.gen(function* () {
        const today = yield* road(false);
        const forked = yield* road(true);
        const all = JSON.stringify({ today, forked });
        assert.isFalse(today.forked, all);
        assert.isTrue(forked.forked, all);
        assert.strictEqual(today.requests, 1, all);
        assert.strictEqual(forked.requests, 1, all);
        // Today the summary goes once, with the outside wake; the outside read then resets the chat.
        assert.deepStrictEqual(
          [forked.outside.summary, forked.next.summary],
          [today.outside.summary, today.next.summary],
          all,
        );
      });
    },
  );

  it.effect.each(["a person's wake", "an outside wake"] as const)(
    "%s after a throwaway outside wake, once the parent is cold, costs no more than today",
    (late) => {
      const fixture = outsideFixture();
      const road = (fork: boolean) => {
        let sessions: KinSessionContext["Service"];
        let broken = false;
        return Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          sessions = yield* KinSessionContext;
          yield* wake("tidewater-first");
          yield* wake("tidewater-work");
          const [first, work] = yield* carryRows;
          // A small conversation: 3,000 tokens past the session's first request.
          yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
            WHERE wakeup_id = ${first!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET context_tokens = 36000 WHERE wakeup_id = ${work!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          // Warm: the outside wake would copy, but its preparation breaks once.
          yield* TestClock.adjust("50 minutes");
          broken = true;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
          yield* Fiber.await(yield* run());
          broken = false;
          const outside = (yield* carryRows).at(-1)!;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          // Past the hour since the parent's last request; the throwaway never read that session.
          yield* TestClock.adjust("12 minutes");
          if (late === "a person's wake") yield* wake("tidewater-later");
          else {
            yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-later"));
            yield* Fiber.join(yield* run());
          }
          const later = (yield* carryRows).at(-1)!;
          return {
            outside: {
              throwaway: outside.threadId.startsWith(forkPrefix),
              sent: outside.sent,
              reason: outside.reason,
            },
            later: { sent: later.sent, reason: later.reason, gapMs: later.gapMs },
          };
        }).pipe(
          Effect.provide(
            carryHarness(
              {
                prepare: fixture.prepare,
                settings: { kinSessionFork: fork },
                toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
                beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
              },
              undefined,
              undefined,
              Layer.succeed(KinSessionFileProbe, {
                present: () =>
                  broken ? Effect.die("fixture preparation broke") : Effect.succeed(true),
              }),
            ),
          ),
          provideDeterministicTestRuntime,
        );
      };
      return Effect.gen(function* () {
        const today = yield* road(false);
        const forked = yield* road(true);
        const all = JSON.stringify({ today, forked });
        assert.isFalse(today.outside.throwaway, all);
        assert.include(
          forked.outside,
          { throwaway: true, sent: "fresh", reason: "fork_prepare" },
          all,
        );
        // Today the outside read reset the chat, so the late wake sends the fresh briefing. Carrying
        // or copying the cold parent re-writes its old briefing and conversation instead.
        assert.strictEqual(forked.later.sent, today.later.sent, all);
      });
    },
  );

  // pass-xon-3 probe: the outside wake's request is refused before any frame (overloaded after
  // the CLI's own retries). Nothing read the parent's prefix after its own last turn, so its cache
  // ends an hour after that turn, whichever road the wake took.
  it.effect.each(["a person's wake", "an outside wake"] as const)(
    "%s after an outside wake refused before any frame costs no more than today",
    (late) => {
      const fixture = outsideFixture();
      const road = (fork: boolean) => {
        let sessions: KinSessionContext["Service"];
        let refused = false;
        return Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          sessions = yield* KinSessionContext;
          yield* wake("tidewater-first");
          yield* wake("tidewater-work");
          const [first, work] = yield* carryRows;
          // A small conversation: 3,000 tokens past the session's first request.
          yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
            WHERE wakeup_id = ${first!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET context_tokens = 36000 WHERE wakeup_id = ${work!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          // Warm: the outside wake copies on ON and runs on the parent today; its request is refused.
          yield* TestClock.adjust("50 minutes");
          refused = true;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
          yield* Fiber.await(yield* run());
          refused = false;
          const outside = (yield* carryRows).at(-1)!;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
            WHERE kind = 'turn'`;
          // Past the hour since the parent's last request; the refused request read nothing.
          yield* TestClock.adjust("12 minutes");
          if (late === "a person's wake") yield* wake("tidewater-later");
          else {
            yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-later"));
            yield* Fiber.join(yield* run());
          }
          const later = (yield* carryRows).at(-1)!;
          return {
            outside: {
              copy: outside.threadId.startsWith(forkPrefix),
              sent: outside.sent,
              status: outside.status,
              requested: outside.lastRequestAt !== null,
            },
            later: { sent: later.sent, reason: later.reason, gapMs: later.gapMs },
          };
        }).pipe(
          Effect.provide(
            harnessWith(
              {
                prepare: fixture.prepare,
                settings: { kinSessionCarry: true, kinSessionFork: fork },
                toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
                beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
                get failed() {
                  return refused;
                },
              },
              carryServices(),
            ),
          ),
          provideDeterministicTestRuntime,
        );
      };
      return Effect.gen(function* () {
        const today = yield* road(false);
        const forked = yield* road(true);
        const all = JSON.stringify({ today, forked });
        assert.isFalse(today.outside.copy, all);
        assert.include(
          forked.outside,
          { copy: true, sent: "fork", status: "failed", requested: true },
          all,
        );
        // Today the outside wake resets the chat, so the late wake sends the fresh briefing, which
        // reads the shared opening. Carrying or copying the parent re-writes its whole history cold.
        assert.strictEqual(forked.later.sent, today.later.sent, all);
      });
    },
  );

  it.effect("a cold parent's fresh start after a copy carries no outside marks or summary", () => {
    const fixture = outsideFixture();
    let sessions: KinSessionContext["Service"];
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      fixture.use(sql);
      sessions = yield* KinSessionContext;
      yield* wake("tidewater-first");
      yield* wake("tidewater-work");
      const [first, work] = yield* carryRows;
      yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
          WHERE wakeup_id = ${first!.wakeupId}`;
      yield* sql`UPDATE kin_wakeups SET context_tokens = 36000 WHERE wakeup_id = ${work!.wakeupId}`;
      yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
          WHERE kind = 'turn'`;
      yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
      yield* Fiber.join(yield* run());
      const copy = (yield* carryRows).at(-1)!;
      assert.include(copy, { sent: "fork" });
      yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
          WHERE kind = 'turn'`;
      yield* TestClock.adjust("2 hours");
      yield* wake("tidewater-later");
      const later = (yield* carryRows).at(-1)!;
      assert.include(later, { sent: "fresh", reason: "copied_cold", threadId: work!.threadId });
      assert.isFalse(yield* outsideRead({ orgId, wakeupId: later.wakeupId }));
      assert.notOk(yield* outsideStamp({ orgId, wakeupId: later.wakeupId }));
      const sent = carriedSend(yield* carryProjection).text ?? "";
      assert.notInclude(sent, "SENTINEL-JUNIPER-7731");
      // A clean turn after it carries as usual.
      yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
          WHERE kind = 'turn'`;
      yield* wake("tidewater-again");
      assert.include((yield* carryRows).at(-1)!, { sent: "carried" });
    }).pipe(
      Effect.provide(
        carryHarness({
          prepare: fixture.prepare,
          toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
          beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
        }),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect(
    "with copying off, rows an earlier copy left change no carry, compaction or text",
    () => {
      const fixture = outsideFixture();
      const road = (copyRows: boolean, context: number) => {
        let sessions: KinSessionContext["Service"];
        return Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          sessions = yield* KinSessionContext;
          yield* wake("tidewater-first");
          yield* wake("tidewater-work");
          const [first, work] = yield* carryRows;
          yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
          WHERE wakeup_id = ${first!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET context_tokens = ${context}, cache_part = 'parent-part'
          WHERE wakeup_id = ${work!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
          WHERE kind = 'turn'`;
          const last = work!.lastRequestAt!;
          yield* sql`INSERT INTO kin_cache_parts VALUES ('parent-part', ${orgId}, 'owner', ${agentId},
          ${selection.model}, ${last}, ${last})`;
          if (copyRows) {
            // What a copy made while the host had copying on: its thread and its sent turn.
            const at = last + 60_000;
            yield* sql`INSERT INTO kin_agent_threads (thread_id, org_id, agent_id, chat_id, started_at, ended_at)
            VALUES ('kin:owner-fork:earlier', ${orgId}, ${agentId}, 'direct',
              ${DateTime.formatIso(DateTime.makeUnsafe(at))}, ${DateTime.formatIso(DateTime.makeUnsafe(at))})`;
            yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at,
              status, event_ids, kind, thread_id, last_request_at, carry_json)
            VALUES ('earlier-copy', ${orgId}, ${agentId}, ${selection.model}, ${at}, ${at}, 'completed',
              '[]', 'turn', 'kin:owner-fork:earlier', ${at},
              '{"sent":"fork","outsideAtBuild":true,"carriedFrom":"parent"}')`;
          }
          yield* TestClock.adjust("52 minutes");
          let requests = 0;
          yield* SessionCompaction.check({
            now: Clock.currentTimeMillis,
            settings: (yield* ServerSettings.ServerSettingsService).getSettings,
            roster: () => "a".repeat(64),
            request: Effect.fn("test.compact")(function* (_candidate, _session, stillDue) {
              assert.isTrue(yield* stillDue);
              requests++;
              return {
                status: "completed" as const,
                summary: "OFF-PARITY summary of the work.",
                usage: { read: 36000, written: 34, input: 5, output: 310, cost: 0.012 },
              };
            }),
          });
          yield* TestClock.adjust("2 hours");
          yield* wake("tidewater-later");
          const later = (yield* carryRows).at(-1)!;
          return {
            compactions: requests,
            later: { sent: later.sent, reason: later.reason, threadId: later.threadId },
            text: carriedSend(yield* carryProjection).text,
          };
        }).pipe(
          Effect.provide(
            carryHarness({
              prepare: fixture.prepare,
              settings: { kinSessionFork: false, kinSessionUpkeep: true },
              toolOutputs: [{ tool: "memory_search", output: "Invented record key W-6" }],
              beforeTurn: ({ threadId }) => readCarryHook(threadId, sessions).pipe(Effect.asVoid),
            }),
          ),
          provideDeterministicTestRuntime,
        );
      };
      return Effect.gen(function* () {
        // 13,000 conversation tokens are worth compacting; 3,000 are carried even when cold.
        for (const [context, compactions, sent] of [
          [46_000, 1, "fresh"],
          [36_000, 0, "carried"],
        ] as const) {
          const base = yield* road(false, context);
          assert.include(base, { compactions });
          assert.strictEqual(base.later.sent, sent);
          // The same state plus an earlier copy's rows: with the switch off, nothing X added reads them.
          assert.deepStrictEqual(yield* road(true, context), base);
        }
      });
    },
  );

  it.effect("a saved summary is kept when the outside wake fails before it is dispatched", () =>
    Effect.gen(function* () {
      const f = outsideFixture();
      let waiter: Deferred.Deferred<void> | undefined;
      let ctx: KinSessionContext["Service"];
      let reject = false;
      const context = Layer.effect(
        KinSessionContext,
        Effect.map(KinSessionContext, (s) => ({
          ...s,
          withMaintenance: <A, E, R>(thread: ThreadId, effect: Effect.Effect<A, E, R>) =>
            (waiter === undefined ? Effect.void : Deferred.succeed(waiter, undefined)).pipe(
              Effect.andThen(s.withMaintenance(thread, effect)),
            ),
        })),
      ).pipe(Layer.provide(KinSessionContext.layer), Layer.provide(presentFixtureSession));
      const offers: string[] = [];
      yield* Effect.gen(function* () {
        const sql = yield* seedCarry;
        f.use(sql);
        ctx = yield* KinSessionContext;
        yield* wake("first");
        yield* wake("work");
        const [first, work] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
        WHERE wakeup_id = ${first!.wakeupId}`;
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
        WHERE kind = 'turn'`;
        yield* sql`INSERT INTO kin_cache_parts SELECT 'review-part', org_id, 'owner', agent_id,
        model, last_request_at, last_request_at FROM kin_wakeups WHERE wakeup_id = ${work!.wakeupId}`;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 46000, cache_part = 'review-part'
        WHERE wakeup_id = ${work!.wakeupId}`;
        yield* TestClock.adjust("52 minutes");
        const services = yield* Effect.context<
          KinEventQueue.KinEventQueue | WakeupRunner.WakeupRunner
        >();
        let joinOutside = Effect.void;
        let requests = 0;
        yield* SessionCompaction.check({
          now: Clock.currentTimeMillis,
          settings: (yield* ServerSettings.ServerSettingsService).getSettings,
          roster: () => "a".repeat(64),
          request: (_candidate, _prior, due) =>
            Effect.gen(function* () {
              assert.isTrue(yield* due);
              requests++;
              const queued = yield* Deferred.make<void>();
              waiter = queued;
              const outside = yield* Effect.gen(function* () {
                yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
                return yield* run();
              }).pipe(Effect.provideContext(services), Effect.orDie);
              joinOutside = Fiber.await(outside).pipe(Effect.asVoid);
              yield* Deferred.await(queued);
              waiter = undefined;
              reject = true;
              return {
                status: "completed",
                summary: "REVIEW-ONCE stored work.",
                usage: { read: 46000, written: 34, input: 5, output: 310, cost: 0.012 },
              } as const;
            }),
        });
        yield* joinOutside;
        reject = false;
        const beforeNext = yield* sql`SELECT summary FROM kin_session_seen`;
        const outside = (yield* carryRows).findLast((r) => r.threadId !== null)!;
        assert.strictEqual(requests, 1);
        assert.isTrue(outside.threadId.startsWith(forkPrefix));
        assert.isFalse(offers.some((s) => s.includes("REVIEW-ONCE")));
        // An abandoned preparation never offered the summary; the original clean parent can
        // retain it without retaining the failed outside request.
        assert.deepStrictEqual(beforeNext, [{ summary: "REVIEW-ONCE stored work." }]);
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              prepare: f.prepare,
              settings: { kinSessionCarry: true, kinSessionFork: true, kinSessionUpkeep: true },
              toolOutputs: [{ tool: "memory_search", output: "invented work" }],
              prepareContent: (input) =>
                reject && input.text.includes("REVIEW-ONCE")
                  ? Effect.die("fixture failed before dispatch")
                  : Effect.succeed(input),
              beforeTurn: ({ threadId, message }) =>
                readCarryHook(threadId, ctx).pipe(
                  Effect.tap(() => Effect.sync(() => offers.push(message?.text ?? ""))),
                  Effect.asVoid,
                ),
            },
            Layer.mergeAll(
              context,
              Layer.succeed(KinBoot, "fixture-boot"),
              Layer.mock(KinAgentSessions)({
                recordToolList: () => {},
                lastToolList: () => "a".repeat(64),
              }),
              Layer.mock(KinWorkspace)({ recipes: () => Effect.succeed([]) }),
            ),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "a copy that never sent its request does not hold off compaction of the clean parent",
    () =>
      Effect.gen(function* () {
        const f = outsideFixture();
        let ctx: KinSessionContext["Service"];
        let reject = false;
        const offers: string[] = [];
        yield* Effect.gen(function* () {
          const sql = yield* seedCarry;
          f.use(sql);
          ctx = yield* KinSessionContext;
          yield* wake("first");
          yield* wake("work");
          const [first, work] = yield* carryRows;
          yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
        WHERE wakeup_id = ${first!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
        WHERE kind = 'turn'`;
          yield* sql`INSERT INTO kin_cache_parts SELECT 'review-part', org_id, 'owner', agent_id,
        model, last_request_at, last_request_at FROM kin_wakeups WHERE wakeup_id = ${work!.wakeupId}`;
          yield* sql`UPDATE kin_wakeups SET context_tokens = 46000, cache_part = 'review-part'
        WHERE wakeup_id = ${work!.wakeupId}`;
          reject = true;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
          yield* Fiber.await(yield* run());
          reject = false;
          const outside = (yield* carryRows).at(-1)!;
          assert.isTrue(outside.threadId.startsWith(forkPrefix));
          assert.include(outside, { status: "failed", sent: "fork", lastRequestAt: null });
          assert.lengthOf(offers, 2);
          yield* TestClock.adjust("51 minutes");
          let requests = 0;
          const input = {
            now: Clock.currentTimeMillis,
            settings: (yield* ServerSettings.ServerSettingsService).getSettings,
            roster: () => "a".repeat(64),
            request: (
              ...[_candidate, _prior, due]: Parameters<
                Parameters<typeof SessionCompaction.check>[0]["request"]
              >
            ) =>
              Effect.gen(function* () {
                assert.isTrue(yield* due);
                requests++;
                return { status: "completed", summary: "Clean work notes.", usage: null } as const;
              }),
          };
          yield* SessionCompaction.check(input);
          assert.strictEqual(requests, 1);
        }).pipe(
          Effect.provide(
            carryHarness({
              prepare: f.prepare,
              settings: { kinSessionFork: true, kinSessionUpkeep: true },
              toolOutputs: [{ tool: "memory_search", output: "invented work" }],
              prepareContent: (input) =>
                reject ? Effect.die("fixture failed before dispatch") : Effect.succeed(input),
              beforeTurn: ({ threadId, message }) =>
                readCarryHook(threadId, ctx).pipe(
                  Effect.tap(() => Effect.sync(() => offers.push(message?.text ?? ""))),
                  Effect.asVoid,
                ),
            }),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("a saved summary is kept when the throwaway's provider fails to start", () =>
    Effect.gen(function* () {
      const f = outsideFixture();
      let waiter: Deferred.Deferred<void> | undefined;
      let ctx: KinSessionContext["Service"];
      let reject = false;
      const context = Layer.effect(
        KinSessionContext,
        Effect.map(KinSessionContext, (s) => ({
          ...s,
          withMaintenance: <A, E, R>(thread: ThreadId, effect: Effect.Effect<A, E, R>) =>
            (waiter === undefined ? Effect.void : Deferred.succeed(waiter, undefined)).pipe(
              Effect.andThen(s.withMaintenance(thread, effect)),
            ),
        })),
      ).pipe(Layer.provide(KinSessionContext.layer), Layer.provide(presentFixtureSession));
      const offers: string[] = [];
      yield* Effect.gen(function* () {
        const sql = yield* seedCarry;
        f.use(sql);
        ctx = yield* KinSessionContext;
        yield* wake("first");
        yield* wake("work");
        const [first, work] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET cache_measurement = '{"read":30000,"written":3000}'
        WHERE wakeup_id = ${first!.wakeupId}`;
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('false'))
        WHERE kind = 'turn'`;
        yield* sql`INSERT INTO kin_cache_parts SELECT 'review-part', org_id, 'owner', agent_id,
        model, last_request_at, last_request_at FROM kin_wakeups WHERE wakeup_id = ${work!.wakeupId}`;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 46000, cache_part = 'review-part'
        WHERE wakeup_id = ${work!.wakeupId}`;
        yield* TestClock.adjust("52 minutes");
        const services = yield* Effect.context<
          KinEventQueue.KinEventQueue | WakeupRunner.WakeupRunner
        >();
        let joinOutside = Effect.void;
        let requests = 0;
        yield* SessionCompaction.check({
          now: Clock.currentTimeMillis,
          settings: (yield* ServerSettings.ServerSettingsService).getSettings,
          roster: () => "a".repeat(64),
          request: (_candidate, _prior, due) =>
            Effect.gen(function* () {
              assert.isTrue(yield* due);
              requests++;
              const queued = yield* Deferred.make<void>();
              waiter = queued;
              const outside = yield* Effect.gen(function* () {
                yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-one"));
                return yield* run();
              }).pipe(Effect.provideContext(services), Effect.orDie);
              joinOutside = Fiber.await(outside).pipe(Effect.asVoid);
              yield* Deferred.await(queued);
              waiter = undefined;
              reject = true;
              return {
                status: "completed",
                summary: "REVIEW-ONCE stored work.",
                usage: { read: 46000, written: 34, input: 5, output: 310, cost: 0.012 },
              } as const;
            }),
        });
        yield* joinOutside;
        reject = false;
        const beforeNext = yield* sql`SELECT summary FROM kin_session_seen`;
        const outside = (yield* carryRows).findLast((r) => r.threadId !== null)!;
        assert.strictEqual(requests, 1);
        assert.isTrue(outside.threadId.startsWith(forkPrefix));
        // The provider never started: no request, so nothing was offered and no request time.
        assert.include(outside, { status: "failed", lastRequestAt: null });
        assert.isFalse(offers.some((s) => s.includes("REVIEW-ONCE")));
        assert.deepStrictEqual(beforeNext, [{ summary: "REVIEW-ONCE stored work." }]);
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              prepare: f.prepare,
              settings: { kinSessionCarry: true, kinSessionFork: true, kinSessionUpkeep: true },
              toolOutputs: [{ tool: "memory_search", output: "invented work" }],
              beforeTurn: (input) =>
                Effect.gen(function* () {
                  if (reject && input.threadId.startsWith(forkPrefix))
                    return yield* new ProviderAdapterTurnStartError({
                      cause: "fixture startup failure",
                      driver: ProviderDriverKind.make("claudeAgent"),
                      runId: input.runId,
                      threadId: input.threadId,
                      providerThreadId: input.providerThread.id,
                    });
                  yield* readCarryHook(input.threadId, ctx);
                  offers.push(input.message?.text ?? "");
                }),
            },
            Layer.mergeAll(
              context,
              Layer.succeed(KinBoot, "fixture-boot"),
              Layer.mock(KinAgentSessions)({
                recordToolList: () => {},
                lastToolList: () => "a".repeat(64),
              }),
              Layer.mock(KinWorkspace)({ recipes: () => Effect.succeed([]) }),
            ),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect.each(["a miss, then a failed miss", "two failed misses"] as const)(
    "a copy that sent its request and then failed still counts its miss (%s)",
    (scenario) => {
      const fixture = outsideFixture();
      let context: KinSessionContext["Service"];
      let firstRead = 0;
      let failing = false;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        context = yield* KinSessionContext;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 1000 WHERE wakeup_id = ${clean!.wakeupId}`;
        const queue = yield* KinEventQueue.KinEventQueue;
        const outside = Effect.fn("test.outside")(function* (id: string) {
          yield* queue.enqueue(forkEvent(id));
          yield* Fiber.await(yield* run());
          return (yield* carryRows).at(-1)!;
        });
        const failedMiss = Effect.fn("test.failedMiss")(function* (id: string) {
          failing = true;
          const row = yield* outside(id);
          failing = false;
          // Its request went out and read nothing of the parent: a miss, then the turn failed.
          assert.include(row, { sent: "fork", status: "failed" });
          assert.isNotNull(row.lastRequestAt);
          return row;
        });
        if (scenario === "a miss, then a failed miss") {
          assert.include(yield* outside("miss-one"), { sent: "fork", missed: 1 });
          assert.include(yield* failedMiss("failed-miss"), { missed: 1 });
        } else {
          yield* failedMiss("failed-miss-one");
          yield* failedMiss("failed-miss-two");
        }
        firstRead = 1000;
        const next = yield* outside("probe");
        // Every copy here sent a request that missed: copying pauses, as after two misses.
        assert.include(next, { sent: "carried", threadId: clean!.threadId, outsideAtBuild: 1 });
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              prepare: fixture.prepare,
              settings: { kinSessionCarry: true, kinSessionFork: true },
              beforeTurn: ({ threadId }) => readCarryHook(threadId, context).pipe(Effect.asVoid),
              get failed() {
                return failing;
              },
            },
            Layer.merge(
              carryServices(),
              Layer.effect(
                KinCacheSessions,
                KinCacheSessions.pipe(
                  Effect.map((cache) => ({
                    ...cache,
                    recordTurn: ({ threadId }) =>
                      Effect.succeed(threadId.startsWith(forkPrefix) ? firstRead : undefined),
                  })),
                ),
              ).pipe(Layer.provide(KinCacheSessions.layer)),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each([
    "a miss, then an unmeasured failed copy",
    "two unmeasured failed copies",
  ] as const)(
    "a sent copy with no measured read that then failed counts as a miss (%s)",
    (scenario) => {
      const fixture = outsideFixture();
      let context: KinSessionContext["Service"];
      let firstRead: number | undefined = 0;
      let failing = false;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        context = yield* KinSessionContext;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 1000 WHERE wakeup_id = ${clean!.wakeupId}`;
        const queue = yield* KinEventQueue.KinEventQueue;
        const outside = Effect.fn("test.outside")(function* (id: string) {
          yield* queue.enqueue(forkEvent(id));
          yield* Fiber.await(yield* run());
          return (yield* carryRows).at(-1)!;
        });
        const unmeasured = Effect.fn("test.unmeasured")(function* (id: string) {
          failing = true;
          firstRead = undefined;
          const row = yield* outside(id);
          failing = false;
          firstRead = 0;
          assert.include(row, { sent: "fork", status: "failed" });
          assert.isNotNull(row.lastRequestAt);
          return row;
        });
        if (scenario === "a miss, then an unmeasured failed copy")
          assert.include(yield* outside("miss-one"), { sent: "fork", missed: 1 });
        else assert.include(yield* unmeasured("unmeasured-zero"), { missed: 1 });
        // Sent and never measured, then failed: it may have written the whole history, so it is
        // a miss, never a hit.
        assert.include(yield* unmeasured("unmeasured-one"), { missed: 1 });
        firstRead = 1000;
        const next = yield* outside("probe");
        // Two misses in a row: copying pauses.
        assert.include(next, { sent: "carried", threadId: clean!.threadId, outsideAtBuild: 1 });
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              prepare: fixture.prepare,
              settings: { kinSessionCarry: true, kinSessionFork: true },
              beforeTurn: ({ threadId }) => readCarryHook(threadId, context).pipe(Effect.asVoid),
              get failed() {
                return failing;
              },
            },
            Layer.merge(
              carryServices(),
              Layer.effect(
                KinCacheSessions,
                KinCacheSessions.pipe(
                  Effect.map((cache) => ({
                    ...cache,
                    recordTurn: ({ threadId }) =>
                      Effect.succeed(threadId.startsWith(forkPrefix) ? firstRead : undefined),
                  })),
                ),
              ).pipe(Layer.provide(KinCacheSessions.layer)),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("a copy that sent nothing does not break the fork miss streak", () => {
    const fixture = outsideFixture();
    let context: KinSessionContext["Service"];
    let firstRead = 0;
    let reject = false;
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      context = yield* KinSessionContext;
      fixture.use(sql);
      yield* wake("clean");
      const [clean] = yield* carryRows;
      yield* sql`UPDATE kin_wakeups SET context_tokens = 1000 WHERE wakeup_id = ${clean!.wakeupId}`;
      const queue = yield* KinEventQueue.KinEventQueue;
      const outside = Effect.fn("test.outside")(function* (id: string) {
        yield* queue.enqueue(forkEvent(id));
        yield* Fiber.await(yield* run());
        return (yield* carryRows).at(-1)!;
      });
      assert.include(yield* outside("miss-one"), { sent: "fork", missed: 1 });
      reject = true;
      // Failed before dispatch: a copy row with no request, neither a hit nor a miss.
      assert.include(yield* outside("never-sent"), {
        sent: "fork",
        status: "failed",
        lastRequestAt: null,
      });
      reject = false;
      assert.include(yield* outside("miss-two"), { sent: "fork", missed: 1 });
      firstRead = 1000;
      const next = yield* outside("probe");
      // Two recorded misses and no hit between them: paused, the wake takes today's road.
      assert.include(next, { sent: "carried", threadId: clean!.threadId, outsideAtBuild: 1 });
    }).pipe(
      Effect.provide(
        harnessWith(
          {
            prepare: fixture.prepare,
            settings: { kinSessionCarry: true, kinSessionFork: true },
            prepareContent: (input) =>
              reject ? Effect.die("fixture failed before dispatch") : Effect.succeed(input),
            beforeTurn: ({ threadId }) => readCarryHook(threadId, context).pipe(Effect.asVoid),
          },
          Layer.merge(
            carryServices(),
            Layer.effect(
              KinCacheSessions,
              KinCacheSessions.pipe(
                Effect.map((cache) => ({
                  ...cache,
                  recordTurn: ({ threadId }) =>
                    Effect.succeed(threadId.startsWith(forkPrefix) ? firstRead : undefined),
                })),
              ),
            ).pipe(Layer.provide(KinCacheSessions.layer)),
          ),
        ),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect.each([
    ["was answered", "answered"],
    ["was refused before any frame", "refused"],
    ["failed before sending", "unsent"],
  ] as const)(
    "a copy that %s moves its parent's keep-warm clock as today's wake would, or not at all",
    ([, outcome]) => {
      const fixture = outsideFixture();
      let reject = false;
      let refused = false;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        const at = clean!.lastRequestAt!;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 1000, cache_part = 'parent-part'
          WHERE wakeup_id = ${clean!.wakeupId}`;
        yield* sql`INSERT INTO kin_cache_parts VALUES ('parent-part', ${orgId}, 'owner', ${agentId},
          ${selection.model}, ${at}, ${at})`;
        yield* TestClock.adjust("10 minutes");
        reject = outcome === "unsent";
        refused = outcome === "refused";
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
        yield* Fiber.await(yield* run());
        reject = false;
        refused = false;
        const copy = (yield* carryRows).at(-1)!;
        assert.include(copy, { sent: "fork" });
        assert.strictEqual(copy.lastRequestAt === null, outcome === "unsent");
        // Today the same wake runs on the parent and is recorded on its part once answered; a copy
        // sends the same opening, so an answered one does too. Any other moves nothing.
        const read = outcome === "answered";
        assert.deepStrictEqual(
          yield* sql`SELECT cache_part, json_extract(carry_json, '$.forkRead') AS "forkRead"
            FROM kin_wakeups WHERE wakeup_id = ${copy.wakeupId}`,
          [{ cache_part: read ? "parent-part" : null, forkRead: read ? 900 : null }],
        );
        const moved = read ? copy.lastRequestAt : at;
        assert.deepStrictEqual(
          yield* sql`SELECT last_turn_at, last_request_at FROM kin_cache_parts`,
          [{ last_turn_at: moved, last_request_at: moved }],
        );
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              prepare: fixture.prepare,
              settings: { kinSessionCarry: true, kinSessionFork: true },
              prepareContent: (input) =>
                reject ? Effect.die("fixture failed before dispatch") : Effect.succeed(input),
              get failed() {
                return refused;
              },
            },
            Layer.merge(
              carryServices(),
              Layer.effect(
                KinCacheSessions,
                KinCacheSessions.pipe(
                  Effect.map((cache) => ({
                    ...cache,
                    // The provider measures a copy's first read only when a frame came back.
                    recordTurn: ({ threadId }) =>
                      Effect.succeed(threadId.startsWith(forkPrefix) && !refused ? 900 : undefined),
                  })),
                ),
              ).pipe(Layer.provide(KinCacheSessions.layer)),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect(
    "with the host's own defaults, an outside wake runs on a copy of the clean chat",
    () => {
      const fixture = outsideFixture();
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
        yield* Fiber.join(yield* run());
        // Copying is on by default: live captures showed every copy reading its parent's cache.
        const copy = (yield* carryRows).at(-1)!;
        assert.include(copy, { sent: "fork", carriedFrom: clean!.threadId });
        assert.isTrue(copy.threadId.startsWith(forkPrefix));
      }).pipe(
        Effect.provide(
          harnessWith(
            { prepare: fixture.prepare, settings: { kinSessionCarry: true } },
            carryServices(),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each([false, true])(
    "a same-chat compaction summary survives an outside wake (fork %s)",
    (enabled) => {
      const fixture = outsideFixture();
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("clean-with-summary");
        const [clean] = yield* carryRows;
        yield* sql`UPDATE kin_session_seen SET summary = 'Invented safe same-chat summary', summary_at = 1`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside-after-summary"));
        yield* Fiber.join(yield* run());
        const turn = (yield* carryRows).at(-1)!;
        // A chat holding a summary takes today's road either way: the summary goes once.
        assert.include(turn, { sent: "fresh", reason: "summary", threadId: clean!.threadId });
        assert.include(carriedSend(yield* carryProjection).text, "Invented safe same-chat summary");
      }).pipe(
        Effect.provide(
          carryHarness({ prepare: fixture.prepare, settings: { kinSessionFork: enabled } }),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("an unlaunched inherited-mark wake forks", () => {
    const fixture = outsideFixture();
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      fixture.use(sql);
      yield* wake("clean");
      const [clean] = yield* carryRows;
      const parent = yield* carryProjection;
      const queue = yield* KinEventQueue.KinEventQueue;
      yield* queue.enqueue({
        ...event("inherited-task"),
        _tag: "task.finished",
        threadId: clean!.threadId,
        messageId: MessageId.make("notice-not-dispatched"),
        taskIds: [NodeId.make("dispatch-task")],
        chatId: KinChatId.make("direct"),
        askedIn: [clean!.wakeupId],
      });
      yield* sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from) VALUES
        (${orgId}, 'inherited-task', 'github')`;
      yield* Fiber.join(yield* run());
      const last = (yield* carryRows).at(-1)!;
      assert.include(last, { sent: "fork", outsideAtBuild: 1, carriedFrom: clean!.threadId });
      assert.isTrue(last.threadId.startsWith(forkPrefix));
      const threads = yield* ThreadManagement.ThreadManagementService;
      // The parent's own first run may get its checkpoint from T3's effect worker meanwhile.
      const runs = (projection: typeof parent) =>
        projection.runs.map(({ checkpointId: _checkpointId, ...run }) => run);
      assert.deepEqual(runs(yield* threads.getThreadProjection(clean!.threadId)), runs(parent));
    }).pipe(
      Effect.provide(carryHarness({ prepare: fixture.prepare })),
      provideDeterministicTestRuntime,
    );
  });

  it.effect.each([
    ["outside", "github", "fork"],
    ["company", undefined, "carried"],
  ] as const)(
    "the answer to an %s ask wakes its home chat on the matching session",
    ([, stamp, sent]) => {
      const fixture = outsideFixture();
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
          VALUES ('direct-lead', ${orgId}, 'direct', 'agent', ${agentId}, 'member', '2026-11-26')`;
        yield* wake("clean");
        const [clean] = yield* carryRows;
        const cleanKey = { orgId, agentId, threadId: clean!.threadId };
        const cleanSeen = yield* (yield* KinSessionContext).previous(cleanKey);
        yield* sql`INSERT INTO kin_asks (org_id, ask_id, serial, agent_id, asker_chat_id, person_id,
          recipient, chat_id, widget_id, request_key, about_json, question, due_at, expires_at,
          asked_at, agent_name, person_name, chat_name, buttons_json, protected, ending, ended_at)
          VALUES (${orgId}, 'ASK-1', 1, ${agentId}, 'direct', 'owner', 'person', 'direct',
            'ask-card', 'ask-key', '[]', 'Invented question?', 1, 2, 0, 'Lead', 'Rhea', 'Rhea',
            '[]', 0, 'answered', 0)`;
        // As `KinAsks.outbox` publishes it: the ask's stamp rides on the answer event.
        const eventId = `${orgId}:ask:ASK-1:answered`;
        if (stamp !== undefined)
          yield* sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from)
            VALUES (${orgId}, ${eventId}, ${stamp})`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue({
          ...event(eventId),
          _tag: "deferral.due",
          dedupeKey: "ask:ASK-1:answered",
          chatId: KinChatId.make("direct"),
          subject: { type: "ask", askId: KinAskId.make("ASK-1"), ending: "answered" },
          lateByMs: 0,
        });
        yield* Fiber.join(yield* run());
        const answer = (yield* carryRows).at(-1)!;
        assert.strictEqual(answer.status, "completed");
        assert.include(answer, { sent, outsideAtBuild: stamp === undefined ? 0 : 1 });
        assert.strictEqual(answer.threadId.startsWith(forkPrefix), stamp !== undefined);
        if (stamp === undefined) {
          assert.strictEqual(answer.threadId, clean!.threadId);
          return;
        }
        assert.include(answer, { carriedFrom: clean!.threadId });
        assert.deepEqual(yield* (yield* KinSessionContext).previous(cleanKey), cleanSeen);
        yield* wake("after-answer");
        const after = (yield* carryRows).at(-1)!;
        assert.include(after, { sent: "carried", threadId: clean!.threadId });
        assert.isFalse(yield* outsideRead({ orgId, wakeupId: after.wakeupId }));
      }).pipe(
        Effect.provide(carryHarness({ prepare: fixture.prepare })),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect(
    "a fork of a compacted clean session is sent the full prompt its refill would get",
    () => {
      const fixture = outsideFixture();
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        yield* wake("compacted");
        const [clean] = yield* carryRows;
        assert.strictEqual(clean?.compacted, 1);
        yield* harborviewChanged();
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
        yield* Fiber.join(yield* run());
        const fork = (yield* carryRows).at(-1)!;
        assert.isTrue(fork.threadId.startsWith(forkPrefix));
        assert.include(fork, { sent: "fork", carriedFrom: clean!.threadId });
        const { text } = carriedSend(yield* carryProjection);
        assert.match(text!, /^Wake up\n\n/);
        assert.include(text, "Harborview Cold Storage");
        assert.notInclude(text, "This turn continues your session");
      }).pipe(
        Effect.provide(carryHarness({ prepare: fixture.prepare, compactsOn: 1 })),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("a wake marked only mid-turn keeps today's reset", () => {
    const fixture = outsideFixture();
    let mark = Effect.void;
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      fixture.use(sql);
      yield* wake("clean");
      const [clean] = yield* carryRows;
      mark = Effect.gen(function* () {
        const [live] = yield* sql<{ wakeupId: KinWakeupId }>`SELECT wakeup_id AS "wakeupId"
          FROM kin_wakeups WHERE status = 'running'`;
        yield* markOutside({ orgId, wakeupId: live!.wakeupId }, "file");
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
      yield* wake("mid-turn");
      mark = Effect.void;
      const [, read] = yield* carryRows;
      assert.include(read, { sent: "carried", threadId: clean!.threadId, outsideAtBuild: 0 });
      yield* wake("after-mid-turn");
      assert.include((yield* carryRows).at(-1), {
        sent: "fresh",
        reason: "marked",
        threadId: clean!.threadId,
        markSource: "earlier_outside_mid_turn",
      });
    }).pipe(
      Effect.provide(carryHarness({ prepare: fixture.prepare, onTurn: () => mark })),
      provideDeterministicTestRuntime,
    );
  });

  it.effect.each(["mixed", "co-owner", "room", "confined"] as const)(
    "an outside wake on the %s road never forks",
    (lane) => {
      const fixture = outsideFixture();
      return Effect.gen(function* () {
        const sql = yield* seedCarryRoom;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        const queue = yield* KinEventQueue.KinEventQueue;
        if (lane === "confined") {
          yield* sql`INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id,
            name, file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id,
            widget_id, added_by_person_id, added_at, state, event_id, reads)
          VALUES (${orgId}, ${"a".repeat(64)}, 'kin-chat-00000000-0000-4000-8000-000000000001',
            'direct', 'bills:fixture', 'IMG_0001.png', 'image', 'image/png', 68, 'fixture', 0, ${agentId},
            'direct', 'bills:fixture', 'owner', 0, 'reading', 'outside', 1)`;
          yield* queue.enqueue({
            ...event("outside"),
            _tag: "bills.read",
            chatId: KinChatId.make("direct"),
            batchId: "fixture",
            bills: ["a".repeat(64)],
          });
        } else {
          if (lane === "co-owner")
            yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = 'zoya'`;
          const ask = yield* ownerSays("outside", lane === "mixed" ? "direct" : "room");
          if (ask._tag !== "chat.message") throw new Error("Expected a chat event");
          yield* queue.enqueue(
            lane === "mixed"
              ? { ...ask, origin: { agentId, chatId: KinChatId.make("room") } }
              : ask,
          );
        }
        yield* sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from) VALUES (${orgId}, 'outside', 'github')`;
        yield* Fiber.join(yield* run());
        const last = (yield* carryRows).at(-1)!;
        assert.include(last, { outsideAtBuild: 1, sent: "fresh" });
        assert.isFalse(last.threadId.startsWith(forkPrefix));
        if (lane === "confined") assert.isTrue(last.threadId.startsWith(BILLS_THREAD_PREFIX));
        assert.notEqual(last.threadId, clean!.threadId);
        assert.isFalse(yield* outsideRead({ orgId, wakeupId: clean!.wakeupId }));
      }).pipe(
        Effect.provide(carryHarness({ prepare: fixture.prepare })),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each([
    [499, 1],
    [500, 0],
  ] as const)(
    "a fork's first request reading %d of 1,000 parent tokens has missed=%d",
    ([firstRead, missed]) => {
      const fixture = outsideFixture();
      let context: KinSessionContext["Service"];
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        fixture.use(sql);
        context = yield* KinSessionContext;
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 1000 WHERE wakeup_id = ${clean!.wakeupId}`;
        yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
        yield* Fiber.join(yield* run());
        assert.include((yield* carryRows).at(-1), { sent: "fork", missed });
        yield* wake("clean-next");
        assert.include((yield* carryRows).at(-1), { sent: "carried", threadId: clean!.threadId });
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              prepare: fixture.prepare,
              settings: { kinSessionCarry: true, kinSessionFork: true },
              beforeTurn: ({ threadId }) => readCarryHook(threadId, context).pipe(Effect.asVoid),
            },
            Layer.merge(
              carryServices(),
              Layer.effect(
                KinCacheSessions,
                KinCacheSessions.pipe(
                  Effect.map((cache) => ({
                    ...cache,
                    recordTurn: ({ threadId }) =>
                      Effect.succeed(threadId.startsWith(forkPrefix) ? firstRead : undefined),
                  })),
                ),
              ).pipe(Layer.provide(KinCacheSessions.layer)),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each(["two misses", "hit between misses", "24 hours later", "another agent"] as const)(
    "limits the fork miss streak: %s",
    (scenario) => {
      const fixture = outsideFixture();
      let context: KinSessionContext["Service"];
      let firstRead = 0;
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        context = yield* KinSessionContext;
        fixture.use(sql);
        yield* wake("clean");
        const [clean] = yield* carryRows;
        yield* sql`UPDATE kin_wakeups SET context_tokens = 1000 WHERE wakeup_id = ${clean!.wakeupId}`;
        const queue = yield* KinEventQueue.KinEventQueue;
        const outside = Effect.fn("test.outside")(function* (id: string) {
          yield* queue.enqueue(forkEvent(id));
          yield* Fiber.join(yield* run());
          return (yield* carryRows).at(-1)!;
        });
        assert.include(yield* outside("miss-one"), { sent: "fork", missed: 1 });
        if (scenario === "hit between misses") {
          firstRead = 1000;
          assert.include(yield* outside("hit"), { sent: "fork", missed: 0 });
          firstRead = 0;
        }
        if (scenario !== "another agent")
          assert.include(yield* outside("miss-two"), { sent: "fork", missed: 1 });
        if (scenario === "another agent") {
          // History belongs to an agent, not to the shared host or company.
          yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
            VALUES ('another-agent', ${orgId}, 'Another lead', 'lead', 'owner', '2026-11-26')`;
          yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
            SELECT 'another-agent', org_id, 'Another lead', 0, models_json, '[]', owner_chat_id
            FROM kin_leads WHERE agent_id = ${agentId}`;
          yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, status, event_ids, carry_json)
            SELECT 'another-' || n || '-' || wakeup_id, org_id, 'another-agent', model, started_at, status, '[]', carry_json
            FROM kin_wakeups CROSS JOIN (SELECT 1 AS n UNION ALL SELECT 2)
            WHERE org_id = ${orgId} AND agent_id = ${agentId} AND json_extract(carry_json, '$.sent') = 'fork'`;
        }
        const shouldPause = scenario === "two misses";
        if (scenario === "24 hours later") {
          yield* TestClock.adjust("24 hours");
          // Only the streak's clock is under test: the clean session reads warm again, as if
          // read a minute ago, so a cold parent's fresh start doesn't stand in for the pause.
          const at = yield* Clock.currentTimeMillis;
          yield* sql`UPDATE kin_wakeups SET last_request_at = ${at - 60_000},
            last_request_kin_at = ${at - 60_000} WHERE wakeup_id = ${clean!.wakeupId}`;
        }
        firstRead = 1000;
        const next = yield* outside("probe");
        if (shouldPause) {
          // Paused, the wake takes today's road: it carries, and the next turn resets.
          assert.include(next, { sent: "carried", threadId: clean!.threadId, outsideAtBuild: 1 });
          yield* wake("clean-next");
          assert.include((yield* carryRows).at(-1), {
            sent: "fresh",
            reason: "marked",
            threadId: clean!.threadId,
          });
          return;
        }
        assert.include(next, { sent: "fork", missed: 0 });
        assert.isTrue(next.threadId.startsWith(forkPrefix));
        if (scenario === "24 hours later") {
          firstRead = 0;
          assert.include(yield* outside("after-probe"), { sent: "fork", missed: 1 });
        }
        yield* wake("clean-next");
        assert.include((yield* carryRows).at(-1), { sent: "carried", threadId: clean!.threadId });
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              prepare: fixture.prepare,
              settings: { kinSessionCarry: true, kinSessionFork: true },
              beforeTurn: ({ threadId }) => readCarryHook(threadId, context).pipe(Effect.asVoid),
            },
            Layer.merge(
              carryServices(),
              Layer.effect(
                KinCacheSessions,
                KinCacheSessions.pipe(
                  Effect.map((cache) => ({
                    ...cache,
                    recordTurn: ({ threadId }) =>
                      Effect.succeed(threadId.startsWith(forkPrefix) ? firstRead : undefined),
                  })),
                ),
              ).pipe(Layer.provide(KinCacheSessions.layer)),
            ),
          ),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("a fork preparation defect sends the whole wake on a fresh disposable thread", () => {
    const fixture = outsideFixture();
    let broken = false;
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      fixture.use(sql);
      yield* wake("clean");
      const [clean] = yield* carryRows;
      const parent = yield* sql`SELECT * FROM kin_session_seen`;
      broken = true;
      yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
      yield* Fiber.await(yield* run());
      const next = (yield* carryRows).at(-1)!;
      assert.include(next, {
        sent: "fresh",
        reason: "fork_prepare",
        throwaway: 1,
        status: "completed",
      });
      assert.isTrue(next.threadId.startsWith(forkPrefix));
      assert.strictEqual(carriedSend(yield* carryProjection).text, "Wake up");
      assert.deepStrictEqual(yield* sql`SELECT * FROM kin_session_seen`, parent);
      assert.isFalse(yield* outsideRead({ orgId, wakeupId: clean!.wakeupId }));
      broken = false;
      yield* wake("clean-next");
      assert.include((yield* carryRows).at(-1), { sent: "carried", threadId: clean!.threadId });
    }).pipe(
      Effect.provide(
        carryHarness(
          { prepare: fixture.prepare },
          undefined,
          undefined,
          Layer.succeed(KinSessionFileProbe, {
            present: () =>
              broken ? Effect.die("fixture fork preparation broke") : Effect.succeed(true),
          }),
        ),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect(
    "an owner's message and reaction steer into the fork, and only posted lines reach the clean note",
    () =>
      Effect.gen(function* () {
        const fixture = outsideFixture();
        const hold = yield* Deferred.make<void>();
        const steers = yield* Queue.unbounded<{ runId: string; messageId: string }>();
        let holdFork = false;
        let context: KinSessionContext["Service"];
        let cleanNote = "";
        const posted = "Dispatch is confirmed for four.";
        const ownerText = "Please confirm dispatch at four.";
        const sentinel = "SENTINEL-JUNIPER-7731";
        yield* Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          context = yield* KinSessionContext;
          const queue = yield* KinEventQueue.KinEventQueue;
          const chat = yield* ChatService.KinChatService;
          const owner = { _tag: "person", orgId, personId: KinPersonId.make("owner") } as const;
          const chatId = KinChatId.make("direct");
          yield* sql`UPDATE kin_chats SET direct_key = 'owner:lead' WHERE org_id = ${orgId} AND chat_id = ${chatId}`;
          yield* sql`INSERT INTO kin_chat_members
          (member_id, org_id, chat_id, principal_kind, person_id, agent_id, role, joined_at)
          VALUES ('direct-owner', ${orgId}, ${chatId}, 'person', 'owner', NULL, 'owner', '2026-11-26'),
            ('direct-lead', ${orgId}, ${chatId}, 'agent', NULL, ${agentId}, 'member', '2026-11-26')`;
          const say = (body: string, clientMessageId: string) =>
            chat.send(owner, { chatId, body, clientMessageId });
          yield* queue.enqueue(
            wakeEvent(yield* say("Check the dispatch schedule.", "clean"), agentId, undefined),
          );
          yield* Fiber.join(yield* run());
          const [clean] = yield* carryRows;
          const [reply] = yield* sql<{ id: KinMessageId }>`SELECT message_id AS id FROM kin_messages
          WHERE org_id = ${orgId} AND source_wakeup_id = ${clean!.wakeupId} AND author_kind = 'agent'`;
          assert.isDefined(reply);
          holdFork = true;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const running = yield* threads.streamDomainEvents.pipe(
            Stream.filter(
              (update) =>
                update.type === "provider-turn.updated" && update.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* queue.enqueue(forkEvent("outside"));
          const active = yield* run();
          yield* Fiber.join(running);
          const fork = (yield* carryRows).at(-1)!;
          assert.include(fork, { status: "running", sent: "fork" });
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* queue.enqueue(wakeEvent(yield* say(ownerText, "during"), agentId, undefined));
              yield* queue.enqueue({
                ...event("during-reaction"),
                _tag: "chat.reaction",
                chatId,
                messageId: reply!.id,
                emoji: "👍",
                provenance: {
                  _tag: "human",
                  personId: owner.personId,
                  memberId: KinMemberId.make("direct-owner"),
                },
              });
            }),
          );
          const steer = yield* Queue.take(steers);
          const forkRequest = carriedSend(yield* carryProjection);
          assert.strictEqual(steer.runId, forkRequest.run.id);
          assert.include(forkRequest.text, sentinel);
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(active);
          assert.deepStrictEqual(
            yield* sql`SELECT tag, state FROM kin_events
          WHERE wakeup_id = ${fork.wakeupId} ORDER BY tag`,
            [
              { tag: "chat.message", state: "done" },
              { tag: "chat.reaction", state: "done" },
              { tag: "github", state: "done" },
            ],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT body FROM kin_messages
          WHERE source_wakeup_id = ${fork.wakeupId} AND author_kind = 'agent'`,
            [{ body: posted }],
          );
          holdFork = false;
          yield* queue.enqueue(
            wakeEvent(yield* say("Anything else?", "after"), agentId, undefined),
          );
          yield* Fiber.join(yield* run());
          assert.include((yield* carryRows).at(-1), { sent: "carried", threadId: clean!.threadId });
          assert.include(cleanNote, ownerText);
          assert.include(cleanNote, posted);
          assert.notInclude(cleanNote, sentinel);
        }).pipe(
          Effect.provide(
            harnessWith(
              {
                settings: {
                  kinSessionCarry: true,
                  kinSessionFork: true,
                  kinBackgroundModelSelection: null,
                  kinTriggerSendOnly: false,
                },
                prepare: fixture.prepare,
                recentChat: true,
                replyText: posted,
                turnText: (input) => input.events.find((item) => item._tag === "github")?.summary,
                toolOutputs: (threadId) =>
                  threadId.startsWith(forkPrefix)
                    ? [{ tool: "kin_github_diff", output: sentinel }]
                    : [],
                holdRunning: () => (holdFork ? hold : undefined),
                providerSteers: steers,
                beforeTurn: ({ threadId }) =>
                  Effect.gen(function* () {
                    const note = yield* readCarryHook(threadId, context);
                    if (!threadId.startsWith(forkPrefix)) cleanNote = note;
                  }),
              },
              Layer.merge(carryServices(), ReplyBridge.layer.pipe(Layer.provideMerge(chatLayers))),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("a fork has the outside-content tool refusal before its first call", () => {
    const fixture = outsideFixture();
    let sql: SqlClient.SqlClient;
    let refusal: string | undefined;
    let denied: ReadonlyArray<string> = [];
    const refusedTools = Object.entries(OUTSIDE_TOOLS).flatMap(([name, policy]) =>
      policy === "refused" ? [name] : [],
    );
    return Effect.gen(function* () {
      sql = yield* seedCarry;
      fixture.use(sql);
      yield* wake("clean");
      yield* (yield* KinEventQueue.KinEventQueue).enqueue(forkEvent("outside"));
      yield* Fiber.join(yield* run());
      assert.include((yield* carryRows).at(-1), { sent: "fork", status: "completed" });
      assert.strictEqual(refusal, SESSION_REFUSAL.outside);
      assert.deepStrictEqual(denied, refusedTools);
    }).pipe(
      Effect.provide(
        carryHarness({
          prepare: fixture.prepare,
          beforeTurn: ({ threadId }) =>
            Effect.gen(function* () {
              if (!threadId.startsWith(forkPrefix)) return;
              const [turn] = yield* sql<{
                wakeupId: KinWakeupId;
              }>`SELECT wakeup_id AS "wakeupId" FROM kin_wakeups
            WHERE org_id = ${orgId} AND thread_id = ${threadId} AND status = 'running'`;
              refusal = yield* fullSessionRefusal(threadId);
              denied = yield* Effect.filter(refusedTools, (name) =>
                outsideToolAllowed({ orgId, agentId, wakeupId: turn!.wakeupId }, name, {}).pipe(
                  Effect.map((allowed) => !allowed),
                ),
              );
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie),
        }),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect(
    "restart interrupts an in-flight fork and requeues it without adopting or changing its parent",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const rebound = yield* Deferred.make<void>();
        let leaveRunning = false;
        const fixture = outsideFixture();
        yield* Effect.gen(function* () {
          const sql = yield* seedCarry;
          fixture.use(sql);
          yield* wake("clean");
          const [clean] = yield* carryRows;
          yield* recordUse(
            {
              orgId,
              agentId,
              seat: "owner",
              model: selection.model,
              fingerprint: "clean-part",
            },
            { wakeupId: clean!.wakeupId, startedAt: 0, lastRequestAt: 0 },
          );
          const untouched = Effect.all([
            sql`SELECT carry_json, context_tokens, cache_part FROM kin_wakeups WHERE wakeup_id = ${clean!.wakeupId}`,
            sql`SELECT * FROM kin_session_seen WHERE thread_id = ${clean!.threadId}`,
            sql`SELECT * FROM kin_cache_parts WHERE fingerprint = 'clean-part'`,
          ]);
          const parent = yield* untouched;
          const queue = yield* KinEventQueue.KinEventQueue;
          const identity = yield* KinIdentity.KinIdentity;
          const fork = ThreadId.make(`${forkPrefix}left-running`);
          const wakeupId = KinWakeupId.make("left-running");
          yield* queue.enqueue(forkEvent("outside"));
          yield* TestClock.adjust("20 seconds");
          yield* Effect.scoped(queue.claim({ orgId, agentId, wakeupId, model: selection.model }));
          yield* markOutside({ orgId, wakeupId }, "github");
          yield* identity.registerAgentThread({
            orgId,
            agentId,
            threadId: fork,
            chatId: KinChatId.make("direct"),
          });
          leaveRunning = true;
          const sent = yield* (yield* ThreadLaunch.ThreadLaunchService).launch({
            commandId: CommandId.make("kin-fork-in-flight"),
            threadId: fork,
            title: "Dispatch",
            projectId: ProjectId.make("kin:org"),
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "system",
            creationSource: "server",
            initialMessage: {
              messageId: MessageId.make(KinIdentity.wakeupMessageId(wakeupId)),
              text: "Only the turn",
              attachments: [],
            },
          });
          yield* Deferred.await(started);
          yield* sql`UPDATE kin_wakeups SET thread_id = ${fork}, run_id = ${sent.projection.runs[0]!.id},
          carry_json = '{"sent":"fork","outsideAtBuild":true}' WHERE wakeup_id = ${wakeupId}`;
          const registry = yield* KinLeadRegistry.KinLeadRegistry;
          const restart = WakeupRunner.WakeupRunner.pipe(
            Effect.flatMap((runner) => runner.recover),
            Effect.provide(
              Layer.fresh(WakeupRunner.layer).pipe(Layer.provideMerge(carryServices("restarted"))),
            ),
            Effect.provideService(KinLeadRegistry.KinLeadRegistry, {
              ...registry,
              register: (id, caller) =>
                registry
                  .register(id, caller)
                  .pipe(Effect.tap(() => Deferred.succeed(rebound, undefined))),
            }),
          );
          const result = yield* Effect.raceFirst(
            restart.pipe(Effect.as("requeued")),
            Deferred.await(rebound).pipe(Effect.as("adopted")),
          );
          assert.strictEqual(result, "requeued");
          assert.deepStrictEqual(
            yield* sql`SELECT status FROM kin_wakeups WHERE wakeup_id = ${wakeupId}`,
            [{ status: "failed" }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT state, attempts FROM kin_events WHERE event_id = 'outside'`,
            [{ state: "queued", attempts: 1 }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT ended_at IS NOT NULL AS ended FROM kin_agent_threads WHERE thread_id = ${fork}`,
            [{ ended: 1 }],
          );
          assert.deepStrictEqual(yield* untouched, parent);
          assert.isFalse(yield* outsideRead({ orgId, wakeupId: clean!.wakeupId }));
          const [retry] = yield* sql<{
            not_before: number;
          }>`SELECT not_before FROM kin_events WHERE event_id = 'outside'`;
          yield* TestClock.adjust(retry!.not_before - (yield* Clock.currentTimeMillis));
          leaveRunning = false;
          yield* Fiber.join(yield* run());
          const retried = (yield* carryRows).at(-1)!;
          assert.notStrictEqual(retried.threadId, fork);
          assert.strictEqual(retried.status, "completed");
          const [wakeAfter, seenAfter, partAfter] = yield* untouched;
          assert.deepStrictEqual([wakeAfter, seenAfter], [parent[0], parent[1]]);
          // The retried copy was answered, so keep-warm times the parent's part from it.
          assert.deepStrictEqual(partAfter, [
            {
              ...parent[2][0],
              last_request_at: retried.lastRequestAt,
              last_turn_at: retried.lastRequestAt,
            },
          ]);
        }).pipe(
          Effect.provide(
            harnessWith(
              {
                prepare: fixture.prepare,
                settings: { kinSessionCarry: true, kinSessionFork: true },
                untilInterrupted: () => leaveRunning,
                onTurn: () =>
                  leaveRunning
                    ? Deferred.succeed(started, undefined).pipe(Effect.asVoid)
                    : Effect.void,
              },
              Layer.merge(
                carryServices(),
                Layer.effect(
                  KinCacheSessions,
                  KinCacheSessions.pipe(
                    Effect.map((cache) => ({
                      ...cache,
                      // The retried copy is answered, so its first read is measured.
                      recordTurn: ({ threadId }) =>
                        Effect.succeed(threadId.startsWith(forkPrefix) ? 900 : undefined),
                    })),
                  ),
                ).pipe(Layer.provide(KinCacheSessions.layer)),
              ),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("with kinSessionFork off, outside wakes run as today", () => {
    let database: SqlClient.SqlClient | undefined;
    const prepare: Memory.Memory["Service"]["prepareWakeup"] = (org, wakeupId) =>
      Effect.gen(function* () {
        if (database !== undefined && wakeupId !== undefined) {
          const [github] = yield* database`SELECT 1 FROM kin_events
            WHERE org_id = ${org} AND wakeup_id = ${wakeupId} AND tag = 'github'`;
          // The real prompt marks a GitHub wake without a trusted trigger.
          if (github !== undefined)
            yield* inheritOutside({
              orgId: org,
              wakeupId,
              eventIds: [],
              shows: "github",
            }).pipe(Effect.provideService(SqlClient.SqlClient, database));
        }
        return { head: "abc", indexAsOf: DateTime.makeUnsafe(0), read: "/private/tmp" };
      }).pipe(Effect.orDie);
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      database = sql;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
        VALUES ('private', ${orgId}, 'team_group', 'Dispatch', 0, '2026-11-26')`;
      yield* wake("dispatch-direct");
      yield* wake("dispatch-group", "private");
      const [direct, group] = yield* carryRows;
      yield* (yield* KinEventQueue.KinEventQueue).enqueue({
        ...event("dispatch-github"),
        _tag: "github",
        deliveryId: "dispatch-delivery",
        dedupeKey: "dispatch-delivery",
        eventName: "push",
        repo: "invented/dispatch",
        summary: "Invented external change",
      });
      yield* Fiber.join(yield* run());
      const github = (yield* carryRows).at(-1)!;
      assert.include(github, { sent: "carried", threadId: direct!.threadId, outsideAtBuild: 1 });
      assert.isTrue(yield* outsideRead({ orgId, wakeupId: github.wakeupId }));
      yield* wake("dispatch-group-next", "private");
      assert.include((yield* carryRows).at(-1), { sent: "carried", threadId: group!.threadId });
      yield* wake("dispatch-direct-next");
      assert.include((yield* carryRows).at(-1), {
        sent: "fresh",
        reason: "marked",
        threadId: direct!.threadId,
      });
    }).pipe(
      Effect.provide(
        carryHarness({
          prepare,
          settings: { kinSessionFork: false },
          beforeTurn: ({ threadId }) => readCarryHook(threadId).pipe(Effect.asVoid),
        }),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect("a task an owner's mixed wake delegated is answered in the run T3 started", () =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const sql = yield* seedCarry;
        const queue = yield* KinEventQueue.KinEventQueue;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
            VALUES ('private', ${orgId}, 'team_group', 'Dispatch', 0, '2026-11-26')`;
        const mixed = yield* ownerSays("dispatch-mixed", "private");
        if (mixed._tag !== "chat.message") throw new Error("Expected a chat event");
        yield* queue.enqueue({ ...mixed, origin: { agentId, chatId: KinChatId.make("direct") } });
        yield* Fiber.join(yield* run());
        const asked = yield* carryProjection;
        const task = yield* taskNotice(asked.thread.id, asked.runs[0]!, "dispatch");
        const { run: notice, message } = yield* task.dispatch;
        yield* (yield* TaskWake.make).enqueue(message);
        yield* (yield* ThreadManagement.ThreadManagementService)
          .streamStoredEventsFrom({
            threadId: asked.thread.id,
            afterSequence: 0,
            eventType: "provider-turn.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "provider-turn.updated" &&
                event.payload.ordinal === notice.ordinal &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const answering = yield* run();
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(answering);
        const last = (yield* carryRows).at(-1)!;
        const [answer] = yield* sql<{ runId: string | null }>`SELECT run_id AS "runId"
            FROM kin_wakeups WHERE wakeup_id = ${last.wakeupId}`;
        // One run answers the finished task: the wake takes over T3's, never starts its own beside it.
        assert.strictEqual(answer?.runId, notice.id);
        // Still a mixed wake: no chat continues it or stores it as a session.
        assert.include(last, { threadId: asked.thread.id, reason: "other_chat" });
        assert.deepStrictEqual(yield* sql`SELECT thread_id FROM kin_session_seen`, []);
      }).pipe(
        Effect.provide(
          carryHarness({ holdRunning: (ordinal) => (ordinal === 2 ? held : undefined) }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "teammates carry only their own chat; a co-owner seat with file tools starts fresh",
    () =>
      Effect.gen(function* () {
        const sql = yield* seedCarry;
        const send = Effect.fn("test.teammateSays")(function* (
          id: string,
          person: string,
          chatId: string,
        ) {
          const member = `${chatId}-${person}`;
          yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind,
          author_person_id, author_member_id, author_role, kind, body, mentions_json, status, created_at)
          VALUES (${id}, ${orgId}, ${chatId},
            (SELECT COALESCE(MAX(seq), 0) + 1 FROM kin_messages WHERE chat_id = ${chatId}),
            'human', ${person}, ${member}, 'member', 'text', 'Invented question', '[]', 'posted', '2026-11-26')`;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(
            laneMessage(id, chatId, person, member),
          );
          yield* Fiber.join(yield* run());
        });
        yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, access, created_at)
        VALUES (${orgId}, 'arjun', 'arjun', 'Arjun', 'member', '2026-11-26')`;
        for (const person of ["zoya", "arjun", "meera"]) {
          const chatId = `direct-${person}`;
          yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, shared_at, shared_from_seq,
          last_seq, created_at) VALUES (${chatId}, ${orgId}, 'direct', ${`${person}:lead`}, 1, 0, 0, '2026-11-26')`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
          role, joined_at) VALUES (${`${chatId}-${person}`}, ${orgId}, ${chatId}, 'person', ${person}, 'member', '2026-11-26')`;
        }
        yield* send("zoya-first", "zoya", "direct-zoya");
        yield* send("arjun-first", "arjun", "direct-arjun");
        yield* send("zoya-second", "zoya", "direct-zoya");
        yield* send("arjun-second", "arjun", "direct-arjun");
        yield* send("meera-first", "meera", "direct-meera");
        yield* send("meera-second", "meera", "direct-meera");
        const [z1, a1, z2, a2, m1, m2] = yield* carryRows;
        assert.notEqual(z1?.threadId, a1?.threadId);
        assert.include(z2, { sent: "carried", threadId: z1!.threadId });
        assert.include(a2, { sent: "carried", threadId: a1!.threadId });
        assert.include(m1, { sent: "fresh", reason: "thread" });
        assert.include(m2, { sent: "fresh", reason: "thread" });
        const saved = yield* sql`SELECT chat_id FROM kin_session_seen ORDER BY chat_id`;
        assert.deepStrictEqual(saved, [{ chat_id: "direct-arjun" }, { chat_id: "direct-zoya" }]);
      }).pipe(Effect.provide(carryHarness()), provideDeterministicTestRuntime),
  );

  it.effect.each(["standing", "edited", "other_chat", "marked", "compacted"] as const)(
    "a confined transcript finishes when its safe briefing no longer proves it: %s",
    (reason) => {
      let current = "Invented team briefing";
      let mark: Effect.Effect<void> = Effect.void;
      return Effect.gen(function* () {
        const sql = yield* seedCarryRoom;
        yield* wake("tidewater-first", "room");
        if (reason === "marked") {
          mark = Effect.gen(function* () {
            const [active] = yield* sql<{ wakeupId: KinWakeupId }>`SELECT wakeup_id AS "wakeupId"
              FROM kin_wakeups WHERE status = 'running' LIMIT 1`;
            yield* markOutside({ orgId, wakeupId: active!.wakeupId }, "file");
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
          yield* wake("tidewater-marked", "room");
          assert.include((yield* carryRows).at(-1), { sent: "carried" });
          assert.deepStrictEqual(yield* sql`SELECT * FROM kin_session_seen`, []);
          mark = Effect.void;
        }
        if (reason === "compacted") assert.strictEqual((yield* carryRows)[0]?.compacted, 1);
        if (reason === "standing") current = "Different audience-safe briefing";
        if (reason === "edited")
          yield* sql`UPDATE kin_messages SET edited_at = '2026-11-29', change_seq = 9 WHERE message_id = 'tidewater-first'`;
        if (reason === "other_chat")
          yield* sql`UPDATE kin_events SET json = json_set(json, '$.origin.chatId', 'other-direct') WHERE event_id = 'tidewater-first'`;
        yield* wake("tidewater-second", "room");
        assert.include((yield* carryRows).at(-1), {
          sent: "fresh",
          reason: reason === "edited" || reason === "compacted" ? "standing" : reason,
        });
      }).pipe(
        Effect.provide(
          carryHarness({
            standingParts: () => [current],
            ...(reason === "compacted" ? { compactsOn: 1 } : {}),
            beforeTurn: () => mark,
          }),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect.each([
    ["warm large", 10_000, 0, "carried", null],
    ["cold large", 10_000, WARM_SESSION_MS + 1, "fresh", "cold_large"],
    ["cold small", 530, WARM_SESSION_MS + 1, "carried", null],
  ] as const)(
    "confined carry has no compaction or refill: %s",
    ([_name, tokens, gap, sent, reason]) =>
      Effect.gen(function* () {
        const sql = yield* seedCarryRoom;
        yield* wake("tidewater-first", "room");
        yield* sql`UPDATE kin_wakeups SET context_tokens = ${tokens},
        cache_measurement = '{"read":500,"written":0}' WHERE org_id = ${orgId}`;
        if (gap !== 0) yield* TestClock.adjust(gap);
        yield* wake("tidewater-second", "room");
        assert.include((yield* carryRows).at(-1), { sent, reason });
      }).pipe(Effect.provide(carryHarness()), provideDeterministicTestRuntime),
  );

  it.effect("a restart and three-hour gap continue a small session", () => {
    let current: KinSessionContext["Service"] | undefined;
    return Effect.gen(function* () {
      current = yield* KinSessionContext;
      yield* seedCarry;
      yield* wake("tidewater-first");
      yield* TestClock.adjust("5 minutes");
      yield* wake("tidewater-second");
      const [, beforeRestart] = yield* carryRows;
      assert.strictEqual(beforeRestart?.sent, "carried");
      yield* Effect.gen(function* () {
        current = yield* KinSessionContext;
        yield* TestClock.adjust("3 hours");
        yield* wake("tidewater-after-restart");
        yield* TestClock.adjust("5 minutes");
        yield* wake("tidewater-after-boot");
      }).pipe(
        Effect.provide(
          Layer.fresh(WakeupRunner.layer).pipe(
            Layer.provideMerge(
              Layer.merge(
                Layer.fresh(KinSessionContext.layer).pipe(Layer.provide(presentFixtureSession)),
                Layer.succeed(KinBoot, "new-boot"),
              ),
            ),
          ),
        ),
      );
      const [, , afterRestart, afterBoot] = yield* carryRows;
      assert.include(afterRestart, { reason: null, sent: "carried" });
      assert.include(afterBoot, { reason: null, sent: "carried" });
      assert.deepStrictEqual(yield* sessions(), [1, 1, 1, 1]);
    }).pipe(
      Effect.provide(
        carryHarness({
          settings: { kinSessionCarry: true, kinSessionFork: true },
          beforeTurn: ({ threadId }) => readCarryHook(threadId, current).pipe(Effect.asVoid),
        }),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect("a timed-out turn that skips capture cannot leave a delta for a fresh turn", () => {
    let timeout = false;
    const reads: string[] = [];
    const writer = Layer.mock(Writer.MemoryWriter)({
      discard: () => Effect.void,
      commitWakeup: () =>
        timeout
          ? Effect.fail(new Memory.MemoryError({ orgId, operation: "fixture commit" }))
          : Effect.succeed({ commit: "fixture" }),
    });
    return Effect.gen(function* () {
      using _deadline = vi
        .spyOn(RunSilence, "waitAsking")
        .mockImplementation((threads, input) =>
          timeout
            ? Effect.succeed({ timedOut: true, run: null, threadId: input.threadId })
            : threads.waitForThread({ ...input, timeoutMs: RunSilence.RUN_SILENCE_MS }),
        );
      yield* seedCarry;
      yield* wake("tidewater-first");
      timeout = true;
      assert.isTrue(Option.isNone(yield* wake("tidewater-timeout").pipe(Effect.option)));
      timeout = false;
      const [, timedOut] = yield* carryRows;
      assert.strictEqual(timedOut?.sent, "carried");
      assert.strictEqual(timedOut?.status, "timed_out");
      assert.isString((yield* KinSessionContext).forThread(timedOut!.threadId)?.delta);
      yield* wake("tidewater-next");
      assert.isTrue(carriedSend(yield* carryProjection).run.freshContext);
      assert.deepStrictEqual(reads, [""]);
    }).pipe(
      Effect.provide(
        carryHarness({
          writer,
          untilInterrupted: (ordinal) => ordinal === 2,
          beforeTurn: (input) =>
            input.runOrdinal !== 3
              ? Effect.void
              : readCarryHook(input.threadId).pipe(
                  Effect.tap((text) => Effect.sync(() => reads.push(text))),
                  Effect.asVoid,
                ),
        }),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect("a released carried turn with a failed cursor capture ends the session", () => {
    const started = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const sql = yield* seedCarry;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
        VALUES ('direct-lead', ${orgId}, 'direct', 'agent', ${agentId}, 'member', '2026-11-26')`;
      yield* wake("tidewater-first");
      const [first] = yield* carryRows;
      assert.strictEqual(first?.captured, 1);
      yield* (yield* KinEventQueue.KinEventQueue).enqueue(
        yield* ownerSays("tidewater-capture", "direct"),
      );
      const active = yield* run();
      yield* Deferred.await(started);
      const [, carrying] = yield* carryRows;
      assert.strictEqual(carrying?.reason, null);
      assert.strictEqual(carrying?.sent, "carried");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projection = yield* carryProjection;
      yield* threads
        .streamStoredEventsFrom({
          threadId: carrying!.threadId,
          afterSequence: 0,
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      yield* sql`WITH RECURSIVE held(seq) AS (
        SELECT 100 UNION ALL SELECT seq + 1 FROM held WHERE seq < ${100 + SESSION_CHANGES_CAP * 4}
      )
      INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_agent_id,
        author_thread_id, author_owner_person_id, author_member_id, source_wakeup_id, author_role,
        kind, body, mentions_json, status, created_at)
      SELECT 'held-' || seq, ${orgId}, 'direct', seq, 'agent', ${agentId}, ${carrying!.threadId},
        'owner', 'direct-lead', ${carrying!.wakeupId}, 'member', 'text', 'Invented', '[]', 'posted',
        '2026-11-26' FROM held`;
      yield* sql`INSERT INTO kin_org_state (org_id, paused, paused_at, paused_by) VALUES (${orgId}, 1, 1000, 'owner')`;
      yield* threads.interruptThread({
        projectId: projection.thread.projectId,
        threadId: carrying!.threadId,
        runId: projection.runs.at(-1)!.id,
        commandId: CommandId.make("fixture-pause"),
      });
      yield* Fiber.join(active);
      const [, released] = yield* carryRows;
      assert.strictEqual(released?.status, "released");
      assert.strictEqual(released?.captured, 0);
      yield* sql`UPDATE kin_org_state SET paused = 0, paused_at = NULL, paused_by = NULL WHERE org_id = ${orgId}`;
      yield* TestClock.adjust(KinStop.PAUSE_POLL_INTERVAL_MS);
      yield* wake("tidewater-after-release");
      const [, , next] = yield* carryRows;
      assert.strictEqual(next?.reason, "ended");
      assert.deepStrictEqual(yield* sessions(), [1, 1, 2]);
    }).pipe(
      Effect.provide(
        carryHarness({
          untilInterrupted: (ordinal) => ordinal === 2,
          beforeTurn: (input) =>
            input.runOrdinal === 2
              ? readCarryHook(input.threadId).pipe(
                  Effect.andThen(Deferred.succeed(started, undefined)),
                  Effect.asVoid,
                )
              : Effect.void,
        }),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect(
    "a carried beside delta lost across boots counts as missed when recovery completes",
    () =>
      Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("tidewater-first");
        yield* harborviewChanged();
        yield* wake("tidewater-carried");
        const [, sent] = yield* carryRows;
        assert.strictEqual(sent?.sent, "carried");
        assert.strictEqual(sent?.missed, 0);
        assert.isTrue((yield* decodeDeltaStats(sent?.delta)).beside);
        // The provider completion survived the crash, but the wake-up had not been captured.
        yield* sql`UPDATE kin_wakeups SET status = 'running', settled_at = NULL,
        carry_json = json_set(carry_json, '$.cursorCaptured', json('false'))
        WHERE wakeup_id = ${sent!.wakeupId}`;
        yield* Effect.gen(function* () {
          const recovered = yield* WakeupRunner.WakeupRunner;
          yield* recovered.recover;
        }).pipe(
          Effect.provide(
            Layer.fresh(WakeupRunner.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.fresh(KinSessionContext.layer),
                  Layer.succeed(KinBoot, "new-boot"),
                ),
              ),
            ),
          ),
        );
        const [, completed] = yield* carryRows;
        assert.strictEqual(completed?.status, "completed");
        assert.strictEqual(completed?.missed, 1);
      }).pipe(
        Effect.provide(
          carryHarness(
            {
              beforeTurn: (input) => readCarryHook(input.threadId).pipe(Effect.asVoid),
            },
            "old-boot",
          ),
        ),
        provideDeterministicTestRuntime,
      ),
  );

  it.effect("the runner's context is the one the Claude hook reads", () => {
    const received: string[] = [];
    const beforeTurn = (input: ProviderAdapterV2TurnInput) =>
      input.runOrdinal === 1
        ? Effect.void
        : readCarryHook(input.threadId).pipe(
            Effect.tap((text) => Effect.sync(() => received.push(text))),
          );
    return Effect.gen(function* () {
      yield* seedCarry;
      yield* wake("tidewater-first");
      yield* harborviewChanged();
      yield* wake("tidewater-second");
      assert.include(received[0], "Harborview Cold Storage");
      assert.strictEqual((yield* carryRows).at(-1)?.missed, 0);
    }).pipe(Effect.provide(carryHarness({ beforeTurn })), provideDeterministicTestRuntime);
  });

  it.effect.each(["shared", "co_owner", "owner_first_elsewhere", "codex"] as const)(
    "a %s turn never builds a change list",
    (seat) => {
      let rules = "Invented standing";
      const context: string[] = [];
      const beforeTurn = ({ threadId }: ProviderAdapterV2TurnInput) =>
        readCarryHook(threadId).pipe(Effect.tap((text) => Effect.sync(() => context.push(text))));
      return Effect.gen(function* () {
        const sql = yield* seedCarry;
        if (seat === "codex") {
          const models = JSON.stringify({ ...selection, instanceId: "codex" });
          yield* sql`UPDATE kin_leads SET models_json = ${models} WHERE org_id = ${orgId}`;
        }
        yield* wake("tidewater-first");
        rules = "Private dispatch rule";
        if (seat === "shared" || seat === "co_owner") {
          const person = seat === "shared" ? "zoya" : "meera";
          yield* sql`INSERT INTO kin_chat_members
          (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
          VALUES ('other-member', ${orgId}, 'other-direct', 'person', ${person}, 'member', '2026-11-26')`;
        }
        const privateList = yield* encodeDefinition({
          ...PRESETS.expenses,
          currency: "USD",
          sensitive: true,
        });
        yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at, definition_json)
          VALUES (${orgId}, 'dispatch', 'Private dispatch list', 'DIS', 0, ${privateList})`;
        yield* sql`DROP TABLE kin_record_comments`;
        yield* wake("tidewater-second", seat === "codex" ? "direct" : "other-direct");
        const sent = carriedSend(yield* carryProjection);
        const [first, row] = yield* carryRows;
        if (seat !== "codex") {
          assert.notStrictEqual(row?.threadId, first?.threadId);
        } else {
          assert.isTrue(sent.run.freshContext);
        }
        assert.strictEqual(sent.text, "Wake up");
        assert.notInclude(context.at(-1), "Private dispatch rule");
        assert.notInclude(context.at(-1), "Private dispatch list");
        assert.isNull(row?.delta);
        assert.strictEqual(row?.sent, "fresh");
        assert.strictEqual(
          row?.reason,
          seat === "codex"
            ? "provider"
            : seat === "shared" || seat === "owner_first_elsewhere"
              ? "ended"
              : "thread",
        );
        assert.strictEqual(
          row?.lane,
          seat === "codex" || seat === "owner_first_elsewhere" ? "owner" : seat,
        );
        if (seat === "shared") {
          yield* sql`UPDATE kin_registers SET name = 'Changed private dispatch list' WHERE register_id = 'dispatch'`;
          yield* wake("tidewater-third", "other-direct");
          assert.include((yield* carryRows).at(-1), { sent: "carried", delta: null });
          const carried = carriedSend(yield* carryProjection).text;
          assert.notInclude(carried, "Private dispatch rule");
          assert.notInclude(carried, "Changed private dispatch list");
          assert.notInclude(carried, "# Standing rules changed since your previous turn");
        }
      }).pipe(
        Effect.provide(
          carryHarness({
            claude: seat !== "codex",
            settings: { kinNonClaudeAgents: true },
            standingRules: () => rules,
            beforeTurn,
          }),
        ),
        provideDeterministicTestRuntime,
      );
    },
  );

  it.effect("a carried turn with an unread hook starts fresh on the next turn", () =>
    Effect.gen(function* () {
      yield* seedCarry;
      yield* wake("tidewater-first");
      yield* harborviewChanged();
      yield* wake("tidewater-unread");
      yield* wake("tidewater-next");
      assert.deepStrictEqual(yield* sessions(), [1, 1, 2]);
      const [, unread, next] = yield* carryRows;
      assert.strictEqual(unread?.missed, 1);
      assert.strictEqual(next?.reason, "missed");
      assert.isUndefined((yield* KinSessionContext).forThread(next!.threadId)?.delta);
    }).pipe(Effect.provide(carryHarness()), provideDeterministicTestRuntime),
  );

  it.effect(
    "a carried turn that rewrites its context is marked missed and the next starts fresh",
    () =>
      Effect.gen(function* () {
        yield* seedCarry;
        yield* wake("tidewater-first");
        yield* wake("tidewater-miss");
        yield* wake("tidewater-next");
        assert.deepStrictEqual(yield* sessions(), [1, 1, 2]);
        const [, missed, next] = yield* carryRows;
        assert.strictEqual(missed?.sent, "carried");
        assert.strictEqual(missed?.missed, 1);
        assert.strictEqual(next?.reason, "missed");
      }).pipe(
        Effect.provide(
          carryHarness({
            beforeTurn: (input) => readCarryHook(input.threadId).pipe(Effect.asVoid),
            cacheWrites: new Map([[2, 16]]),
          }),
        ),
        provideDeterministicTestRuntime,
      ),
  );

  it.effect(
    "after a compaction the next turn re-sends the full prompt with the change list in the same session",
    () =>
      Effect.gen(function* () {
        const sql = yield* seedCarry;
        yield* wake("tidewater-compacted");
        const [first] = yield* carryRows;
        yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
          VALUES (${orgId}, ${first!.wakeupId}, 1)`;
        yield* harborviewChanged();
        yield* wake("tidewater-refill");
        const [previous, next] = yield* carryRows;
        assert.strictEqual(previous?.compacted, 1);
        assert.strictEqual(next?.sent, "refill");
        assert.deepStrictEqual(yield* sessions(), [1, 1]);
        assert.isTrue(yield* turnSensitive(orgId, next!.wakeupId));
        const { run, text } = carriedSend(yield* carryProjection);
        assert.notStrictEqual(run.freshContext, true);
        assert.match(text!, /^Wake up\n\n/);
        assert.include(text, "Harborview Cold Storage");
        assert.notInclude(text, "This turn continues your session");
      }).pipe(Effect.provide(carryHarness({ compactsOn: 1 })), provideDeterministicTestRuntime),
  );

  it.effect("a finished task taken in the same session gets its change list in the steer", () =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* seedCarry;
        yield* wake("tidewater-first");
        yield* harborviewChanged();
        const first = yield* carryProjection;
        const task = yield* taskNotice(first.thread.id, first.runs[0]!, "tidewater");
        const { run: notice, message } = yield* task.dispatch;
        yield* (yield* TaskWake.make).enqueue(message);
        const queue = yield* KinEventQueue.KinEventQueue;
        yield* queue.enqueue(yield* ownerSays("tidewater-task-question", "direct"));
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* threads
          .streamStoredEventsFrom({
            threadId: first.thread.id,
            afterSequence: 0,
            eventType: "provider-turn.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "provider-turn.updated" &&
                event.payload.ordinal === notice.ordinal &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const active = yield* run();
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(active);
        const result = yield* carryProjection;
        assert.deepStrictEqual(yield* sessions(), [1, 1]);
        const row = (yield* carryRows).at(-1);
        const steer = result.messages.find(
          (message) => message.id === KinIdentity.steerMessageId(row!.wakeupId, 1),
        );
        assert.strictEqual(steer?.runId, notice.id);
        const sent = steer?.text;
        assert.match(sent!, /^Tidewater message/);
        assert.include(sent, "Harborview Cold Storage");
        assert.strictEqual(row?.sent, "carried");
        assert.strictEqual(row?.missed, 0);
      }).pipe(
        Effect.provide(
          carryHarness({
            holdRunning: (ordinal) => (ordinal === 2 ? held : undefined),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("a person's Stop before prompt submit records no miss and ends carry", () => {
    const started = Deferred.makeUnsafe<void>();
    const misses: unknown[] = [];
    return Effect.gen(function* () {
      yield* seedCarry;
      yield* wake("tidewater-first");
      const queue = yield* KinEventQueue.KinEventQueue;
      yield* queue.enqueue(yield* ownerSays("tidewater-stop", "direct"));
      const active = yield* run();
      yield* Deferred.await(started);
      const [, row] = yield* carryRows;
      const stop = yield* KinStop.KinStop;
      yield* stop.attach(yield* KinStop.makeFanOut(Option.none()));
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* threads
        .streamStoredEventsFrom({
          threadId: row!.threadId,
          afterSequence: 0,
          eventType: "provider-turn.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      assert.deepStrictEqual(
        yield* stop.interrupt([{ _tag: "person", orgId, personId: KinPersonId.make("owner") }], {
          orgId,
          wakeupId: row!.wakeupId,
        }),
        { interrupted: true },
      );
      yield* Fiber.join(active);
      const [, stopped] = yield* carryRows;
      assert.strictEqual(stopped?.sent, "carried");
      assert.strictEqual(stopped?.status, "interrupted");
      assert.strictEqual(stopped?.missed, 0);
      assert.isEmpty(misses);
      assert.isUndefined((yield* KinSessionContext).forThread(row!.threadId)?.delta);
      yield* wake("tidewater-next");
      assert.include((yield* carryRows).at(-1), { reason: "ended", endedDetail: "stopped" });
      assert.isTrue(carriedSend(yield* carryProjection).run.freshContext);
    }).pipe(
      Effect.provide(
        Layer.merge(
          carryHarness({
            untilInterrupted: (ordinal) => ordinal === 2,
            beforeTurn: (input) =>
              input.runOrdinal === 2
                ? Deferred.succeed(started, undefined).pipe(Effect.asVoid)
                : Effect.void,
          }),
          Logger.layer([
            Logger.make(({ message }) => {
              if (Array.isArray(message) && message[0] === "Kin carried turn context not read")
                misses.push(message[1]);
            }),
          ]),
        ),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect("records a carry decision but still starts fresh while carrying is off", () => {
    const logs: unknown[] = [];
    const toolHash = "a".repeat(64);
    return Effect.gen(function* () {
      yield* seed;
      yield* seedDirectChats;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_leads SET owner_chat_id = 'direct' WHERE agent_id = ${agentId}`;
      yield* wake("shadow-first");
      yield* wake("shadow-second");
      assert.deepStrictEqual(yield* sessions(), [1, 2]);
      const rows = yield* sql<{
        wakeup_id: KinWakeupId;
        thread_id: ThreadId;
        carry_json: string;
        standing_key: string;
        context_tokens: number;
        last_request_at: number;
      }>`SELECT * FROM kin_wakeups ORDER BY started_at, wakeup_id`;
      const [first, second] = rows;
      assert.isString(first?.carry_json, "first fresh turn records its shadow decision");
      const started = decodeCarryStamp(first!.carry_json);
      assert.include(started, { carry: false, reason: "ended", lane: "owner" });
      assert.isString(second?.carry_json, "second fresh turn records its shadow decision");
      assert.include(decodeCarryStamp(second!.carry_json), {
        carry: true,
        reason: null,
        carriedFrom: started.sessionStart,
        sessionStart: second!.wakeup_id,
      });
      assert.strictEqual(first?.context_tokens, 30);
      assert.isNumber(first?.last_request_at);
      const toolResults = [
        { tool: "lookup", results: 2, chars: 19 },
        ...Array.from({ length: 11 }, (_, i) => ({
          tool: `tool_${13 - i}`,
          results: 1,
          chars: 13 - i,
        })),
      ];
      assert.strictEqual(logs.length, 2);
      assert.deepInclude(logs[1], { toolResults, carry: { carry: true, reason: null } });

      const refreshAt = second!.last_request_at + 10_000;
      yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.sessionStart', ${started.sessionStart})
        WHERE wakeup_id = ${second!.wakeup_id}`;
      yield* sql`INSERT INTO kin_wakeups
        (wakeup_id, org_id, agent_id, thread_id, model, started_at, status, event_ids, kind, carry_json, last_request_at, last_request_kin_at, context_tokens)
        VALUES ('shadow-refresh', ${orgId}, ${agentId}, ${second!.thread_id}, ${selection.model}, ${refreshAt},
          'completed', '[]', 'upkeep', ${first!.carry_json}, ${refreshAt}, ${refreshAt}, 120)`;
      const storedKey = decodeStandingInstructions(second!.standing_key);
      const compare = carryFacts(
        { orgId, agentId, wakeupId: KinWakeupId.make("candidate") },
        {
          threadId: second!.thread_id,
          ownerThread: true,
          ownerChat: { chatId: "direct", audience: null, authorized: true },
          driver: "claudeAgent",
          model: selection,
          instructionsSha: storedKey.instructions,
          toolListSha: toolHash,
          standing: storedKey.standing,
          seenStanding: { key: storedKey.standing, wakeupId: KinWakeupId.make(second!.wakeup_id) },
          enabled: true,
          now: refreshAt + WARM_SESSION_MS - 1,
          wallNow: refreshAt + WARM_SESSION_MS + 1,
          stopRevision: 0,
        },
      );
      const refreshed = yield* compare;
      assert.strictEqual(refreshed.facts.gapMs, WARM_SESSION_MS + 1);
      assert.strictEqual(refreshed.facts.companyGapMs, WARM_SESSION_MS - 1);
      assert.strictEqual(refreshed.contextTokens, 120);
      assert.deepStrictEqual(decideCarry(refreshed.facts), { carry: true });
      yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
        VALUES (${orgId}, ${first!.wakeup_id}, 1)`;
      assert.deepStrictEqual(decideCarry((yield* compare).facts), {
        carry: true,
      });
      yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
        VALUES (${orgId}, ${first!.wakeup_id}, 1, 'mail')`;
      assert.deepStrictEqual(decideCarry((yield* compare).facts), {
        carry: false,
        reason: "marked",
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          harnessWith(
            {
              settings: { kinSessionCarry: false },
              toolOutputs: [
                { tool: "lookup", output: "invented" },
                { tool: "lookup", output: "result only" },
                ...Array.from({ length: 13 }, (_, i) => ({
                  tool: `tool_${i + 1}`,
                  output: "x".repeat(i + 1),
                })),
              ],
            },
            Layer.mock(KinAgentSessions)({
              recordToolList: () => {},
              lastToolList: (_threadId, sessionId?: string) =>
                sessionId === undefined || sessionId === "invented-mcp-credential"
                  ? toolHash
                  : null,
            }),
          ),
          Logger.layer([
            Logger.make(({ message }) => {
              if (Array.isArray(message) && message[0] === "Kin wake-up context.")
                logs.push(message[1]);
            }),
          ]),
        ),
      ),
      provideDeterministicTestRuntime,
    );
  });

  it.effect("stamps a missing cursor and still captures the context tokens and tool list", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* seedDirectChats;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE kin_record_changes`;
      yield* wake("tidewater-missing-cursor");
      const [stamp] = yield* sql<{
        cursor: string;
        captured: number;
        contextTokens: number;
        toolList: string;
      }>`SELECT json_type(carry_json, '$.cursor') AS cursor,
        json_extract(carry_json, '$.cursorCaptured') AS captured, context_tokens AS "contextTokens",
        json_extract(carry_json, '$.toolListSha') AS "toolList"
        FROM kin_wakeups WHERE org_id = ${orgId} LIMIT 1`;
      assert.deepStrictEqual(stamp, {
        cursor: "null",
        captured: 0,
        contextTokens: 30,
        toolList: "a".repeat(64),
      });
    }).pipe(
      Effect.provide(
        harnessWith(
          {},
          Layer.mock(KinAgentSessions)({
            recordToolList: () => {},
            lastToolList: () => "a".repeat(64),
          }),
        ),
      ),
      provideDeterministicTestRuntime,
    ),
  );

  it.effect("starts every wake-up in a fresh session with the full prompt, committing each", () =>
    Effect.gen(function* () {
      let commits = 0;
      const prompts: Array<KinLeadPromptInput> = [];
      const writer = Layer.mock(Writer.MemoryWriter)({
        appendJournal: () => Effect.void,
        commitWakeup: () => Effect.sync(() => (commits++, { commit: "fixture" })),
        discard: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        yield* seed;
        yield* seedDirectChats;
        // Back to back in one direct chat, at one level and model: still no session carries over.
        for (const id of ["m1", "m2", "m3"]) {
          yield* wake(id);
          yield* TestClock.adjust("1 minute");
        }
        assert.deepStrictEqual(yield* sessions(), [1, 2, 3]);
        assert.lengthOf(prompts, 3);
        assert.strictEqual(commits, 3);
      }).pipe(Effect.provide(harness({ writer, prompts })));
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("an asked review starts its turn only while its asker can still see the repo", () =>
    Effect.gen(function* () {
      const prompts: Array<KinLeadPromptInput> = [];
      const github = new FakeGitHub(emptyWorld("rhea-gh", 0));
      github.addRepo({ full_name: "tidewater/ledger", collaborators: ["zoya-gh"] });
      const login = Layer.mock(KinGitHubLogin)({
        connected: () => Effect.succeed(true),
        account: () =>
          Effect.succeed({
            login: "rhea-gh",
            orgs: ["tidewater"],
            scopes: ["repo"],
            problem: null,
          }),
        ghDirectory: "/nonexistent",
        gh: (args, stdin) =>
          Effect.sync(() => {
            const answer = runGh(github, args, stdin ?? "");
            return { code: answer.code, ...cappedOutput(answer.out + (answer.err ?? "")) };
          }),
      });
      const asked = (number: number) =>
        decodeEvent({
          _tag: "github",
          orgId,
          agentId,
          eventId: `asked-${number}`,
          receivedAt: "2026-11-08T00:00:00.000Z",
          dedupeKey: `asked:tidewater/ledger#${number}`,
          provenance: { _tag: "system" },
          deliveryId: `asked:tidewater/ledger#${number}`,
          eventName: "review_request",
          repo: "tidewater/ledger",
          summary: `review asked on tidewater/ledger#${number}`,
          trigger: {
            key: `review:tidewater/ledger#${number}`,
            kind: "review_request",
            item: "pull",
            number,
            url: `https://github.com/tidewater/ledger/pull/${number}`,
            title: "Round a total",
            author: "zoya-gh",
            association: "COLLABORATOR",
            inside: true,
            text: "Invented",
          },
          askedBy: "zoya",
          chatId: "dm-zoya",
        });
      yield* Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, github_login,
            created_at, access)
          VALUES ('zoya', 'org', 'zoya', 'Zoya', 'zoya-gh', '2026-11-08T00:00:00.000Z', 'member')`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
          VALUES ('dm-zoya', 'org', 'direct', 'zoya:lead', 0, '2026-11-08T00:00:00.000Z')`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
            role, joined_at)
          VALUES ('zoya-member', 'org', 'dm-zoya', 'person', 'zoya', 'member', '2026-11-08T00:00:00.000Z')`;
        const queue = yield* KinEventQueue.KinEventQueue;
        yield* queue.enqueue(asked(1));
        yield* Fiber.join(yield* run());
        assert.lengthOf(prompts, 1);
        // Taken off the repo after asking: the queued excerpt never reaches a prompt.
        github.world.repos.find((repo) => repo.full_name === "tidewater/ledger")!.collaborators =
          [];
        yield* queue.enqueue(asked(2));
        yield* Fiber.join(yield* run());
        assert.lengthOf(prompts, 1);
        const [refused] = yield* sql<{ refused: number }>`SELECT
            json_extract(json, '$._reviewAccessRefusedIn') IS wakeup_id AS refused
          FROM kin_events WHERE event_id = 'asked-2'`;
        assert.strictEqual(refused?.refused, 1);
      }).pipe(Effect.provide(harness({ prompts }).pipe(Layer.provide(login))));
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("interrupts mid-wake-up without counting an attempt and admits the next claim", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      // What the agent staged before the server stopped lands; it is never dropped.
      const memory: Array<string> = [];
      let staged = true;
      const writer = Layer.mock(Writer.MemoryWriter)({
        appendJournal: () => Effect.void,
        staged: () => Effect.sync(() => staged),
        commitWakeup: (_org, _wakeup, outcome) =>
          Effect.sync(() => {
            staged = false;
            memory.push(`commit ${outcome}`);
            return { commit: "landed" };
          }),
        discard: () => Effect.sync(() => void memory.push("discard")),
      });
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const runner = yield* WakeupRunner.WakeupRunner;
        const sql = yield* SqlClient.SqlClient;
        yield* queue.enqueue(event("interrupt"));
        const fiber = yield* run();
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
        assert.deepStrictEqual(
          yield* sql`SELECT status, memory_commit FROM kin_wakeups ORDER BY wakeup_id`,
          [{ status: "interrupted", memory_commit: "landed" }],
        );
        assert.deepStrictEqual(memory, ["commit completed", "discard"]);
        assert.deepStrictEqual(yield* sql`SELECT state, attempts FROM kin_events`, [
          { state: "queued", attempts: 0 },
        ]);
        yield* queue.enqueue(event("next"));
        yield* TestClock.adjust("20 seconds");
        const events = yield* Effect.scoped(
          queue.claim({ orgId, agentId, wakeupId: KinWakeupId.make("next"), model: "test" }),
        );
        assert.deepStrictEqual(
          events.map((item) => item.eventId),
          [event("interrupt").eventId, event("next").eventId],
        );
        yield* queue.finish({ orgId, wakeupId: KinWakeupId.make("next"), status: "completed" });
        assert.isDefined(runner);
      }).pipe(
        Effect.provide(
          harness({
            writer,
            prepare: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("backs off a cross-process busy claim on TestClock instead of spinning", () =>
    Effect.gen(function* () {
      yield* seed;
      const queue = yield* KinEventQueue.KinEventQueue;
      const sql = yield* SqlClient.SqlClient;
      yield* queue.enqueue(event("blocker"));
      yield* TestClock.adjust("20 seconds");
      yield* Effect.scoped(
        queue.claim({ orgId, agentId, wakeupId: KinWakeupId.make("blocker"), model: "test" }),
      );
      yield* queue.enqueue(event("waiting"));
      const fiber = yield* run();
      yield* queue.finish({ orgId, wakeupId: KinWakeupId.make("blocker"), status: "completed" });
      yield* TestClock.adjust("4 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      assert.strictEqual((yield* sql`SELECT * FROM kin_wakeups`).length, 1);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events ORDER BY event_id`, [
        { state: "done" },
        { state: "done" },
      ]);
    }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );

  it.effect.each([
    [
      "an owner-only run's quiet card is not readable by a member who joins later",
      "completed",
      "Finished",
      "Lead finished.",
      "owner_only",
    ],
    [
      "shows the last note on both quiet cards of a shared run",
      "completed",
      "Finished",
      "Lead finished.",
      "shared",
    ],
    [
      "asks twice about a quiet owed run before it is interrupted",
      "interrupted",
      "Stopped",
      "Nothing it hadn't finished was sent. Ask again to start fresh.",
      "owner_only",
    ],
    [
      "asks twice about a quiet owed run before it fails",
      "failed",
      "Ended",
      "Lead stopped working on it.",
      "owner_only",
    ],
  ] as const)("%s", ([, status, title, text, audience]) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const hold = yield* Deferred.make<void>();
      const work = yield* Queue.unbounded<void>();
      const completions: Array<Parameters<KinReplyBridge["Service"]["complete"]>[0]> = [];
      const bridge = Layer.mock(KinReplyBridge)({
        lane: () =>
          Effect.succeedSome({
            chatId: KinChatId.make("direct"),
            mode: "reply" as const,
            owed: true,
            voice: "text",
            leadName: "Lead",
          }),
        preparing: () => Effect.void,
        begin: () => Effect.void,
        complete: (input) =>
          Effect.sync(() => {
            completions.push(input);
          }),
        end: () => Effect.void,
        failed: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        yield* privateRequest("quiet-ask", audience === "shared");
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const fiber = yield* run();
        yield* Deferred.await(entered);
        const [wake] = yield* sql<{ id: string; threadId: ThreadId; audience: string }>`
          SELECT wakeup_id AS id, thread_id AS "threadId", audience FROM kin_wakeups
          WHERE org_id = ${orgId}`;
        assert.strictEqual(wake?.audience, audience);
        yield* toolCall(work, wake!.threadId);
        if (status === "completed") {
          const projection = yield* threads.getThreadProjection(wake!.threadId);
          const providerTurn = projection.providerTurns[0]!;
          const now = yield* DateTime.now;
          const ordinal = projection.turnItems.at(-1)!.ordinal;
          const base = {
            threadId: wake!.threadId,
            runId: projection.runs[0]!.id,
            nodeId: providerTurn.nodeId,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            nativeItemRef: null,
            parentItemId: null,
            status: "completed" as const,
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          };
          const segment = (id: string, ordinal: number, text: string) => ({
            ...base,
            id: TurnItemId.make(id),
            ordinal,
            type: "assistant_message" as const,
            messageId: MessageId.make(id),
            text,
            streaming: false,
          });
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              segment("progress-note", ordinal + 1, "Checking the quote."),
              {
                ...base,
                id: TurnItemId.make("quote-tool"),
                ordinal: ordinal + 2,
                type: "dynamic_tool" as const,
                toolName: "fixture_tool",
                input: {},
              },
              segment("pending-reply", ordinal + 3, "The quote is ready."),
            ].map((payload) => ({
              id: EventId.make(payload.id),
              threadId: base.threadId,
              occurredAt: now,
              type: "turn-item.updated" as const,
              payload,
            })),
          });
        }
        const cards = sql`SELECT substr(m.client_message_id, 6) AS id, w.chat_id AS chat, w.type,
          json_extract(w.state_json, '$.outcome.title') AS outcome, json_extract(w.state_json, '$.outcome.text') AS text,
          CASE WHEN json_extract(w.state_json, '$.detail') LIKE 'Last note:%'
            THEN substr(json_extract(w.state_json, '$.detail'), 1,
              instr(json_extract(w.state_json, '$.detail'), char(10)) - 1) END AS detail
          FROM kin_widgets w JOIN kin_messages m ON m.org_id = w.org_id AND m.message_id = w.message_id
          WHERE w.org_id = ${orgId} ORDER BY m.seq`;
        const first = {
          id: `kin-quiet-run:${wake!.id}:1`,
          chat: "direct",
          type: "choice",
          outcome: null,
          text: null,
          detail: audience === "shared" ? "Last note: “Checking the quote.”" : null,
        };
        const second = { ...first, id: `kin-quiet-run:${wake!.id}:2` };
        yield* TestClock.adjust("14 minutes");
        assert.deepStrictEqual(yield* cards, []);
        yield* TestClock.adjust("1 minute");
        assert.deepStrictEqual(yield* cards, [first]);
        yield* TestClock.adjust("45 minutes");
        const noAnswer = { ...first, outcome: "No answer", text: "It kept going." };
        assert.deepStrictEqual(yield* cards, [noAnswer, second]);
        yield* TestClock.adjust("2 hours");
        assert.deepStrictEqual(yield* cards, [noAnswer, second]);
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups WHERE org_id = ${orgId}`, [
          { status: "running" },
        ]);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(wake!.threadId)).runs.map((entry) => entry.status),
          ["running"],
        );
        if (status === "interrupted") {
          const projection = yield* threads.getThreadProjection(wake!.threadId);
          yield* threads.interruptThread({
            projectId: projection.thread.projectId,
            threadId: wake!.threadId,
            runId: projection.runs[0]!.id,
            commandId: CommandId.make("stop-quiet-run"),
          });
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        } else yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(yield* cards, [noAnswer, { ...second, outcome: title, text }]);
        if (status === "completed") {
          if (audience === "owner_only") yield* joinQuietRunChat();
          const chat = yield* ChatService.KinChatService;
          const history = yield* chat.history(quietRunTeammate, {
            chatId: KinChatId.make("direct"),
            beforeSeq: 10,
            limit: 10,
          });
          assert.lengthOf(history.widgets, audience === "owner_only" ? 0 : 2);
          for (const widget of history.widgets)
            assert.include(
              (widget.state as { detail: string }).detail,
              "Last note: “Checking the quote.”",
            );
        }
        assert.lengthOf(completions, 1);
        assert.strictEqual(completions[0]?.stopped, status === "interrupted");
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              entered,
              holdRunning: hold,
              work,
              failed: status === "failed",
              untilInterrupted: status === "interrupted",
            },
            chatLayers.pipe(Layer.provideMerge(bridge)),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("posts only the answer to a message sent while a stopped run is winding down", () =>
    Effect.gen(function* () {
      const holdInterrupt = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const continueSteer = yield* Deferred.make<void>();
      const holdRunning = yield* Deferred.make<void>();
      const entered = yield* Queue.unbounded<ThreadId>();
      const steered = yield* Queue.unbounded<{ runId: string; messageId: string }>();
      const journal: Array<string> = [];
      const oldReply = "The Tidewater Freight invoice is ready at 48,000.";
      const newReply = "The Tidewater Freight invoice is ready at 42,000.";
      const writer = Layer.mock(Writer.MemoryWriter)({
        appendJournal: (_org, _wakeup, lines) =>
          Effect.sync(() => {
            journal.push(...lines);
          }),
        staged: () => Effect.succeed(false),
        commitWakeup: () => Effect.succeed({ commit: "none" }),
        discard: () => Effect.void,
      });
      let afterSteerClaim = Effect.void;
      yield* Effect.gen(function* () {
        yield* privateRequest("first");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE kin_orgs SET name = 'Tidewater Freight' WHERE org_id = ${orgId}`;
        yield* sql`UPDATE kin_people SET display_name = 'Rhea' WHERE org_id = ${orgId}`;
        yield* sql`UPDATE kin_leads SET name = 'Ada' WHERE org_id = ${orgId}`;
        yield* sql`UPDATE kin_agents SET display_name = 'Ada' WHERE org_id = ${orgId}`;
        const queue = yield* KinEventQueue.KinEventQueue;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const stop = yield* KinStop.KinStop;
        yield* stop.attach(yield* KinStop.makeFanOut(Option.none()));

        const first = yield* run();
        const threadId = yield* Queue.take(entered);
        const [wake] = yield* sql<{ wakeupId: KinWakeupId }>`SELECT wakeup_id AS "wakeupId"
          FROM kin_wakeups WHERE org_id = ${orgId}`;
        const running = yield* threads
          .streamStoredEventsFrom({
            threadId,
            afterSequence: 0,
            eventType: "provider-turn.updated",
          })
          .pipe(
            Stream.map(({ event }) => event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runCollect,
            Effect.map((events) => events[0]!),
          );
        assert(running.type === "provider-turn.updated");
        const say = Effect.fn("test.say")(function* (id: string) {
          const message = yield* ownerSays(id, "direct");
          yield* sql`UPDATE kin_chats SET last_seq = (
            SELECT MAX(seq) FROM kin_messages WHERE org_id = ${orgId} AND chat_id = 'direct')
            WHERE org_id = ${orgId} AND chat_id = 'direct'`;
          yield* queue.enqueue(message);
        });
        yield* say("before-stop");
        yield* Queue.take(steered);
        const projection = yield* threads.getThreadProjection(threadId);
        const root = projection.runs[0]!;
        const now = yield* DateTime.now;
        const item = {
          id: TurnItemId.make("tidewater-held"),
          threadId,
          runId: root.id,
          nodeId: running.payload.nodeId,
          providerThreadId: running.payload.providerThreadId,
          providerTurnId: running.payload.id,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: projection.turnItems.at(-1)!.ordinal + 1,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message" as const,
          messageId: MessageId.make("tidewater-held"),
          text: oldReply,
          streaming: false,
        };
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make(item.id),
              threadId,
              occurredAt: now,
              type: "turn-item.updated",
              payload: item,
            },
          ],
        });

        assert.deepStrictEqual(
          yield* stop.interrupt([{ _tag: "person", orgId, personId: KinPersonId.make("owner") }], {
            orgId,
            wakeupId: wake!.wakeupId,
          }),
          { interrupted: true },
        );
        const posted = sql`SELECT author_kind, body FROM kin_messages
          WHERE org_id = ${orgId} AND chat_id = 'direct' AND author_kind <> 'human' ORDER BY seq`;
        const receipt = { author_kind: "system", body: "Rhea stopped Ada." };
        assert.deepStrictEqual(yield* posted, [receipt]);
        afterSteerClaim = Effect.gen(function* () {
          const rows =
            yield* sql`SELECT 1 FROM kin_events WHERE org_id = ${orgId} AND event_id = 'after-stop'`.pipe(
              Effect.orDie,
            );
          if (rows.length === 0) return;
          yield* Deferred.succeed(checked, undefined);
          yield* Deferred.await(continueSteer);
        });
        yield* say("after-stop");
        yield* Deferred.await(checked);
        yield* Deferred.succeed(holdInterrupt, undefined);
        yield* threads
          .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === root.id &&
                event.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        afterSteerClaim = Effect.void;
        yield* Deferred.succeed(continueSteer, undefined);
        yield* Effect.raceFirst(Queue.take(entered), Fiber.join(first));
        yield* Deferred.succeed(holdRunning, undefined);
        yield* Fiber.join(first);

        if ((yield* queue.readyLeads(orgId)).length > 0) yield* Fiber.join(yield* run());
        assert.deepStrictEqual(yield* posted, [receipt, { author_kind: "agent", body: newReply }]);
        assert.deepStrictEqual(journal, [`Not sent: ${cutLabel(oldReply)}`]);
        const [fresh] = yield* sql<{ wakeupId: string }>`SELECT wakeup_id AS "wakeupId"
          FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'completed'`;
        assert.isDefined(fresh);
        assert.notStrictEqual(fresh?.wakeupId, wake!.wakeupId);
        assert.deepStrictEqual(
          yield* sql`SELECT event_id, state, wakeup_id, replied_at IS NOT NULL AS answered
            FROM kin_events WHERE org_id = ${orgId} ORDER BY event_id`,
          [
            { event_id: "after-stop", state: "done", wakeup_id: fresh?.wakeupId, answered: 1 },
            { event_id: "before-stop", state: "done", wakeup_id: wake!.wakeupId, answered: 0 },
            { event_id: "first", state: "done", wakeup_id: wake!.wakeupId, answered: 0 },
          ],
        );
      }).pipe(
        Effect.provide(
          harnessWith(
            {
              untilInterrupted: (ordinal) => ordinal === 1,
              holdInterrupt,
              holdRunning,
              replyText: newReply,
              providerSteers: steered,
              onTurn: ({ threadId }) => Queue.offer(entered, threadId).pipe(Effect.asVoid),
              afterSteerClaim: Effect.suspend(() => afterSteerClaim),
              writer,
            },
            ReplyBridge.layer.pipe(Layer.provideMerge(chatLayers)),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect.each([
    [
      "keeps a wake-up whose run works every 10 minutes running for 3 hours, until it ends",
      19,
      false,
    ],
    ["marks a quiet notice run and clears the mark when work resumes", 5, true],
  ] as const)("%s", ([, calls, quiet]) =>
    Effect.gen(function* () {
      const holdRunning = yield* Deferred.make<void>();
      const work = yield* Queue.unbounded<void>();
      const outcomes: Array<string> = [];
      const rescues: Array<boolean> = [];
      const bridge = Layer.mock(KinReplyBridge)({
        lane: () =>
          Effect.succeedSome({
            chatId: KinChatId.make("owner-chat"),
            mode: quiet ? "notice" : "reply",
            owed: !quiet,
            voice: "text",
            leadName: "Lead",
          }),
        preparing: () => Effect.void,
        begin: () => Effect.void,
        complete: (input) => Effect.sync(() => void rescues.push(input.rescue)),
        end: () => Effect.void,
        failed: (input) => Effect.sync(() => void outcomes.push(input.outcome)),
      });
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        yield* queue.enqueue(event("long"));
        const running = yield* threads.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const fiber = yield* run();
        yield* Fiber.join(running);
        const [wakeup] = yield* sql<{ threadId: string }>`
          SELECT thread_id AS "threadId" FROM kin_wakeups`;
        const threadId = ThreadId.make(wakeup!.threadId);
        for (let call = 1; call <= calls; call++) {
          yield* toolCall(work, threadId);
          if (call < calls) yield* TestClock.adjust("10 minutes");
        }
        if (quiet) {
          const lastActivity = yield* Clock.currentTimeMillis;
          yield* TestClock.adjust("15 minutes");
          assert.deepStrictEqual(
            yield* sql`SELECT status, quiet_since FROM kin_wakeups WHERE org_id = ${orgId}`,
            [{ status: "running", quiet_since: lastActivity }],
          );
          yield* TestClock.adjust("4 minutes");
          yield* toolCall(work, threadId);
          const secondActivity = yield* Clock.currentTimeMillis;
          yield* TestClock.adjust("11 minutes");
          assert.deepStrictEqual(
            yield* sql`SELECT status, quiet_since FROM kin_wakeups WHERE org_id = ${orgId}`,
            [{ status: "running", quiet_since: null }],
          );
          yield* TestClock.adjust("49 minutes");
          assert.deepStrictEqual(
            yield* sql`SELECT status, quiet_since FROM kin_wakeups WHERE org_id = ${orgId}`,
            [{ status: "running", quiet_since: secondActivity }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT type FROM kin_widgets WHERE org_id = ${orgId}`,
            [],
          );
          yield* TestClock.adjust("4 minutes");
          yield* toolCall(work, threadId);
          const thirdActivity = yield* Clock.currentTimeMillis;
          yield* TestClock.adjust("11 minutes");
          assert.deepStrictEqual(
            yield* sql`SELECT status, quiet_since FROM kin_wakeups WHERE org_id = ${orgId}`,
            [{ status: "running", quiet_since: null }],
          );
          yield* TestClock.adjust("4 minutes");
          assert.deepStrictEqual(
            yield* sql`SELECT status, quiet_since FROM kin_wakeups WHERE org_id = ${orgId}`,
            [{ status: "running", quiet_since: thirdActivity }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT type FROM kin_widgets WHERE org_id = ${orgId}`,
            [],
          );
        }
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups WHERE org_id = ${orgId}`, [
          { status: "running" },
        ]);
        yield* Deferred.succeed(holdRunning, undefined);
        yield* Fiber.join(fiber);
        const runs = (yield* threads.getThreadProjection(threadId)).runs;
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups WHERE org_id = ${orgId}`, [
          { status: "completed" },
        ]);
        assert.deepStrictEqual(
          runs.map((entry) => entry.status),
          ["completed"],
        );
        assert.deepStrictEqual(rescues, [true]);
        assert.deepStrictEqual(outcomes, []);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          harnessWith({ holdRunning, work }, chatLayers.pipe(Layer.provideMerge(bridge))),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect.each(["mark", "clear"] as const)(
    "keeps waiting when the advisory quiet %s write fails",
    (write) =>
      Effect.gen(function* () {
        const holdRunning = yield* Deferred.make<void>();
        const work = yield* Queue.unbounded<void>();
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          yield* (yield* KinEventQueue.KinEventQueue).enqueue(event("quiet-write-failure"));
          const fiber = yield* run();
          const [wakeup] = yield* sql<{ threadId: string }>`
            SELECT thread_id AS "threadId" FROM kin_wakeups WHERE org_id = ${orgId}`;
          const threadId = ThreadId.make(wakeup!.threadId);
          yield* toolCall(work, threadId);
          if (write === "clear") {
            yield* TestClock.adjust("15 minutes");
            yield* TestClock.adjust("4 minutes");
            yield* toolCall(work, threadId);
          }
          yield* sql`CREATE TEMP TRIGGER reject_quiet_write BEFORE UPDATE OF quiet_since ON kin_wakeups
            WHEN NEW.quiet_since IS ${sql.literal(write === "mark" ? "NOT NULL" : "NULL")}
            BEGIN SELECT RAISE(ABORT, 'fixture quiet write failed'); END`;
          yield* TestClock.adjust(write === "clear" ? "11 minutes" : "15 minutes");
          assert.isUndefined(fiber.pollUnsafe());
          yield* sql`DROP TRIGGER reject_quiet_write`;
          yield* Deferred.succeed(holdRunning, undefined);
          yield* Fiber.join(fiber);
          assert.deepStrictEqual(
            yield* sql`SELECT status, quiet_since FROM kin_wakeups WHERE org_id = ${orgId}`,
            [{ status: "completed", quiet_since: null }],
          );
        }).pipe(Effect.provide(harness({ holdRunning, work })));
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "recovers abandoned and completed wake-ups once after restart without relaunching",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        yield* queue.enqueue(event("abandoned"));
        yield* TestClock.adjust("20 seconds");
        yield* Effect.scoped(
          queue.claim({ orgId, agentId, wakeupId: KinWakeupId.make("abandoned"), model: "test" }),
        );
        const missingThread = ThreadId.make("provisional-thread");
        yield* (yield* KinIdentity.KinIdentity).registerAgentThread({
          orgId,
          agentId,
          threadId: missingThread,
        });
        yield* sql`UPDATE kin_leads SET thread_id = ${missingThread} WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
        yield* sql`UPDATE kin_wakeups SET thread_id = ${missingThread} WHERE org_id = ${orgId} AND wakeup_id = 'abandoned'`;
        yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash) VALUES (${orgId}, 'abandoned', 'item:test', 'hash')`;
        const recoveryWriter = Layer.mock(Writer.MemoryWriter)({
          commitWakeup: () =>
            Effect.fail(new Writer.MemoryWriteRejected({ reason: "fixture commit failure" })),
          discard: () => Effect.void,
        });
        yield* WakeupRunner.WakeupRunner.pipe(
          Effect.flatMap((recovery) => recovery.recover),
          Effect.provide(Layer.fresh(WakeupRunner.layer).pipe(Layer.provide(recoveryWriter))),
        );
        assert.deepStrictEqual(yield* sql`SELECT attempts, not_before FROM kin_events`, [
          { attempts: 0, not_before: null },
        ]);
        assert.deepStrictEqual(yield* sql`SELECT thread_id FROM kin_leads`, [{ thread_id: null }]);
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups`, [
          { status: "interrupted" },
        ]);
        yield* Fiber.join(yield* run());
        // Reconstruct a crash before the atomic usage capture and charge committed.
        yield* sql`DELETE FROM kin_budget_charges WHERE org_id = ${orgId}`;
        yield* sql`UPDATE kin_budget SET lead_units = 0 WHERE org_id = ${orgId}`;
        yield* sql`UPDATE kin_wakeups SET status = 'running', ended_at = NULL, tokens_json = NULL, quiet_since = 1 WHERE status = 'completed'`;
        yield* sql`UPDATE kin_events SET state = 'claimed' WHERE state = 'done'`;
        // A restart continuation of the wake-up's run, with its own attempt and provider turn.
        const [root] = yield* sql<{ runId: string }>`
          SELECT run_id AS "runId" FROM orchestration_v2_projection_runs ORDER BY ordinal`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider,
            provider_thread_id, status, requested_at, completed_at, payload_json, provider_instance_id)
          SELECT 'restart-continuation', thread_id, ordinal + 1, provider, provider_thread_id, status,
            requested_at, completed_at, json_set(payload_json, '$.id', 'restart-continuation',
              '$.ordinal', ordinal + 1, '$.restartContinuationOfRunId', run_id,
              '$.activeAttemptId', 'restart-attempt'), provider_instance_id
          FROM orchestration_v2_projection_runs WHERE run_id = ${root!.runId}`;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts (attempt_id, thread_id, run_id,
            attempt_ordinal, root_node_id, provider, provider_thread_id, provider_turn_id, status,
            payload_json, provider_instance_id)
          SELECT 'restart-attempt', thread_id, 'restart-continuation', attempt_ordinal, root_node_id,
            provider, provider_thread_id, 'restart-turn', status, json_set(payload_json,
              '$.id', 'restart-attempt', '$.runId', 'restart-continuation',
              '$.providerTurnId', 'restart-turn'), provider_instance_id
          FROM orchestration_v2_projection_run_attempts WHERE run_id = ${root!.runId}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id,
            provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at,
            payload_json)
          SELECT 'restart-turn', thread_id, provider_thread_id, node_id, 'restart-attempt', ordinal + 1,
            status, started_at, completed_at, json_set(payload_json, '$.id', 'restart-turn',
              '$.runAttemptId', 'restart-attempt', '$.ordinal', ordinal + 1)
          FROM orchestration_v2_projection_provider_turns WHERE run_attempt_id IN (
            SELECT attempt_id FROM orchestration_v2_projection_run_attempts
            WHERE run_id = ${root!.runId})`;
        const [stale] = yield* sql<{ wakeupId: KinWakeupId; threadId: ThreadId; runId: RunId }>`
          SELECT wakeup_id AS "wakeupId", thread_id AS "threadId", run_id AS "runId"
          FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'running'`;
        yield* sql`INSERT INTO kin_chat_members
          (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
          VALUES ('owner-chat-lead', ${orgId}, 'owner-chat', 'agent', ${agentId}, 'member',
            '2026-11-08T00:00:00.000Z')`;
        yield* postQuietRunCard(
          {
            ...stale!,
            orgId,
            agentId,
            ask: 1,
            lane: {
              chatId: KinChatId.make("owner-chat"),
              mode: "reply",
              owed: true,
              voice: "text",
              leadName: "Lead",
            },
          },
          yield* ThreadManagement.ThreadManagementService,
          stale!,
        );
        const recoveredRunner = yield* WakeupRunner.WakeupRunner.pipe(
          Effect.provide(Layer.fresh(WakeupRunner.layer)),
        );
        yield* recoveredRunner.recover;
        yield* recoveredRunner.recover;
        assert.deepStrictEqual(
          yield* sql`SELECT json_extract(state_json, '$.outcome.title') AS title FROM kin_widgets
            WHERE org_id = ${orgId} AND chat_id = 'owner-chat' AND type = 'choice'`,
          [{ title: "Finished" }],
        );
        const [usageRow] = yield* sql<{
          tokens_json: string;
        }>`SELECT tokens_json FROM kin_wakeups WHERE status = 'completed'`;
        assert.strictEqual((yield* decodeUsage(usageRow!.tokens_json)).length, 2);
        assert.deepStrictEqual(
          yield* sql`SELECT quiet_since FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'completed'`,
          [{ quiet_since: null }],
        );
        assert.strictEqual((yield* (yield* Budget.KinBudget).get(orgId)).leadUnits, 111);
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups ORDER BY status`, [
          { status: "completed" },
          { status: "interrupted" },
        ]);
        const [row] = yield* sql<{ thread_id: string }>`SELECT thread_id FROM kin_leads`;
        const projection =
          yield* (yield* ThreadManagement.ThreadManagementService).getThreadProjection(
            ThreadId.make(row!.thread_id),
          );
        // The wake-up's run and its continuation: recovery launched nothing.
        assert.strictEqual(projection.runs.length, 2);
        assert.deepStrictEqual(yield* sql`SELECT state, attempts FROM kin_events`, [
          { state: "done", attempts: 0 },
        ]);
      }).pipe(Effect.provide(harnessWith({}, chatLayers)), provideDeterministicTestRuntime),
  );

  it.effect.each(["projection", "decode"] as const)(
    "finalizes recovery after a %s failure instead of retrying forever",
    (failure) =>
      Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        yield* queue.enqueue(event("recovery-failure"));
        yield* Fiber.join(yield* run());
        yield* sql`UPDATE kin_wakeups SET status = 'running', ended_at = NULL`;
        yield* sql`UPDATE kin_events SET state = 'claimed'`;
        if (failure === "decode") yield* sql`UPDATE kin_wakeups SET run_id = ''`;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const runner = yield* WakeupRunner.WakeupRunner.pipe(
          Effect.provide(Layer.fresh(WakeupRunner.layer)),
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            ...threads,
            getThreadRecords: () => Effect.die("projection unavailable"),
          }),
        );
        yield* runner.recover;
        yield* runner.recover;
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups`, [{ status: "failed" }]);
        assert.deepStrictEqual(yield* sql`SELECT state, attempts FROM kin_events`, [
          { state: "queued", attempts: 1 },
        ]);
      }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );

  it.effect("wakes another lead while the first has a held queued run", () =>
    Effect.gen(function* () {
      yield* seed;
      const queue = yield* KinEventQueue.KinEventQueue;
      const sql = yield* SqlClient.SqlClient;
      yield* queue.enqueue(event("first"));
      yield* Fiber.join(yield* run());
      const [lead] = yield* sql<{ thread_id: string }>`SELECT thread_id FROM kin_leads`;
      const threadId = ThreadId.make(lead!.thread_id);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("hold"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("held-message"),
        threadId,
        messageId: MessageId.make("held-message"),
        text: "Held",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("held-second"),
        threadId,
        messageId: MessageId.make("held-second"),
        text: "Held",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("hold-queue"),
        threadId,
      });
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!.status,
        "queued",
      );
      yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
        SELECT 'lead-z', org_id, display_name, role, owner_person_id, created_at FROM kin_agents WHERE agent_id = 'lead'`;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
        SELECT 'lead-z', org_id, name, level_since, models_json, worker_projects_json, owner_chat_id FROM kin_leads WHERE agent_id = 'lead'`;
      yield* queue.enqueue(event("busy"));
      yield* queue.enqueue({ ...event("other"), agentId: KinAgentId.make("lead-z") });
      yield* TestClock.adjust("20 seconds");
      const next = (yield* queue.readyLeads(orgId))[0];
      assert.strictEqual(next?.agentId, "lead-z");
      yield* Fiber.join(
        yield* (yield* WakeupRunner.WakeupRunner)
          .runOnce(orgId, next!.agentId)
          .pipe(Effect.forkChild),
      );
      assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events WHERE event_id = 'other'`, [
        { state: "done" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events WHERE event_id = 'busy'`, [
        { state: "queued" },
      ]);
    }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );

  it.effect("runs two leads' wake-ups at the same time", () =>
    Effect.gen(function* () {
      const holdRunning = yield* Deferred.make<void>();
      const enteredThreads = yield* Queue.unbounded<ThreadId>();
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const runner = yield* WakeupRunner.WakeupRunner;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
          SELECT 'lead-z', org_id, display_name, role, owner_person_id, created_at FROM kin_agents WHERE agent_id = 'lead'`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
          SELECT 'lead-z', org_id, name, level_since, models_json, worker_projects_json, owner_chat_id FROM kin_leads WHERE agent_id = 'lead'`;
        yield* queue.enqueue(event("first"));
        yield* queue.enqueue({ ...event("other"), agentId: KinAgentId.make("lead-z") });
        yield* runner.start;
        yield* TestClock.adjust("20 seconds");
        const entered = [yield* Queue.take(enteredThreads), yield* Queue.take(enteredThreads)];
        assert.notStrictEqual(entered[0], entered[1]);
        assert.deepStrictEqual(
          yield* sql`SELECT agent_id FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'running' ORDER BY agent_id`,
          [{ agent_id: "lead" }, { agent_id: "lead-z" }],
        );
        yield* Deferred.succeed(holdRunning, undefined);
        while (true) {
          const changed = yield* queue.changes(orgId);
          const running =
            yield* sql`SELECT wakeup_id FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'running' ORDER BY wakeup_id`;
          if (running.length === 0) break;
          yield* changed;
        }
        assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events ORDER BY event_id`, [
          { state: "done" },
          { state: "done" },
        ]);
      }).pipe(
        Effect.provide(
          harness({
            holdRunning,
            onTurn: ({ threadId }) => Queue.offer(enteredThreads, threadId).pipe(Effect.asVoid),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("steers a second message in the lane into the running turn, in the same wake-up", () =>
    Effect.gen(function* () {
      const wholeThreadReads: Array<ThreadId> = [];
      const holdRunning = yield* Deferred.make<void>();
      const providerSteers = yield* Queue.unbounded<{ runId: string; messageId: string }>();
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        yield* queue.enqueue(yield* ownerSays("ask"));
        const running = yield* threads.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const fiber = yield* run();
        yield* Fiber.join(running);
        yield* queue.enqueue(yield* ownerSays("again"));
        const steered = yield* Queue.take(providerSteers);
        yield* Deferred.succeed(holdRunning, undefined);
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(wholeThreadReads, [], "the wake-up read no thread's whole history");
        const [wakeup, ...others] = yield* sql<{
          wakeupId: string;
          runId: string;
          threadId: string;
          status: string;
        }>`
          SELECT wakeup_id AS "wakeupId", run_id AS "runId", thread_id AS "threadId", status
          FROM kin_wakeups ORDER BY wakeup_id`;
        assert.lengthOf(others, 0);
        assert.strictEqual(wakeup!.status, "completed");
        assert.deepStrictEqual(steered, {
          runId: wakeup!.runId,
          messageId: KinIdentity.steerMessageId(KinWakeupId.make(wakeup!.wakeupId), 1),
        });
        // One turn answered both: the steer started no run of its own.
        const runs = (yield* threads.getThreadProjection(ThreadId.make(wakeup!.threadId))).runs;
        assert.deepStrictEqual(
          runs.map((entry) => entry.id),
          [wakeup!.runId],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT event_id, state, wakeup_id FROM kin_events ORDER BY event_id`,
          ["again", "ask"].map((id) => ({
            event_id: id,
            state: "done",
            wakeup_id: wakeup!.wakeupId,
          })),
        );
        // Answered, so no later wake-up is owed it.
        assert.deepStrictEqual(yield* queue.readyLeads(orgId), []);
      }).pipe(
        Effect.scoped,
        Effect.provide(harness({ holdRunning, providerSteers, wholeThreadReads })),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("delivers every message steered into a running wake-up, the sixth and tenth too", () =>
    Effect.gen(function* () {
      const holdRunning = yield* Deferred.make<void>();
      const providerSteers = yield* Queue.unbounded<{ runId: string; messageId: string }>();
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        yield* queue.enqueue(yield* ownerSays("ask"));
        const running = yield* threads.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const fiber = yield* run();
        yield* Fiber.join(running);
        const [wakeup] = yield* sql<{ wakeupId: string; runId: string }>`
          SELECT wakeup_id AS "wakeupId", run_id AS "runId" FROM kin_wakeups`;
        const wakeupId = KinWakeupId.make(wakeup!.wakeupId);
        for (let n = 1; n <= 10; n++) {
          yield* queue.enqueue(yield* ownerSays(`again-${String(n).padStart(2, "0")}`));
          assert.deepStrictEqual(yield* Queue.take(providerSteers), {
            runId: wakeup!.runId,
            messageId: KinIdentity.steerMessageId(wakeupId, n),
          });
        }
        yield* Deferred.succeed(holdRunning, undefined);
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups`, [
          { status: "completed" },
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT state, wakeup_id FROM kin_events ORDER BY event_id`,
          Array.from({ length: 11 }, () => ({ state: "done", wakeup_id: wakeup!.wakeupId })),
        );
      }).pipe(Effect.scoped, Effect.provide(harness({ holdRunning, providerSteers })));
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect.each([
    ["takes over T3's run for a finished task instead of starting its own", true, false, false],
    [
      "a finished task's run on a session that read outside text starts outside-read",
      true,
      true,
      false,
    ],
    ["a finished task's run inherits a sensitive entry mark", true, false, true],
    ["answers a finished task whose run already ended in a fresh turn", false, true, true],
    [
      "requeues a finished task if its marked run ends during preparation",
      true,
      true,
      false,
      "ends",
    ],
    [
      "a finished task started during preparation inherits its marks at the second claim",
      true,
      true,
      false,
      "late",
    ],
    [
      "requeues a finished task marked by its own run during preparation",
      true,
      false,
      false,
      "local-marks",
    ],
    ["fails a finished task at the run attempt limit", true, true, false, "exhausted"],
  ] as const)("%s", ([, live, outside, sensitive, timing]) =>
    Effect.gen(function* () {
      const startsDuringPreparation = timing === "late";
      const endsDuringPreparation =
        timing === "ends" || timing === "local-marks" || timing === "exhausted";
      const wholeThreadReads: Array<ThreadId> = [];
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const registered = yield* Deferred.make<void>();
      let turns = 0;
      let prepares = 0;
      const calls: Array<string> = [];
      const refusals: Array<string | undefined> = [];
      const outcomes: Array<string> = [];
      const failureBridge =
        timing === "exhausted"
          ? Layer.mock(KinReplyBridge)({
              lane: () =>
                Effect.succeedSome({
                  chatId: KinChatId.make("owner-chat"),
                  mode: "notice",
                  owed: true,
                  voice: "text",
                  leadName: "Lead",
                }),
              preparing: () => Effect.void,
              begin: () => Effect.void,
              complete: () => Effect.void,
              end: () => Effect.void,
              failed: (input) => Effect.sync(() => void outcomes.push(input.outcome)),
            })
          : Layer.empty;
      let mark: Effect.Effect<void> = Effect.void;
      let inspectEarly: Effect.Effect<void> = Effect.void;
      let inspectAtGate: Effect.Effect<void> = Effect.void;
      let check: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
      const onTurn = ({ threadId }: { readonly threadId: ThreadId }) =>
        Effect.suspend(() => {
          if (++turns === 1) return mark;
          if ((live && turns === 2) || (!live && turns === 3))
            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(endsDuringPreparation ? Effect.void : check(threadId)),
            );
          return Effect.void;
        });
      const prepare = () =>
        Effect.gen(function* () {
          if (++prepares === 2 && live) yield* inspectEarly;
          return { head: "abc", indexAsOf: DateTime.makeUnsafe(0), read: "/private/tmp" };
        });
      yield* Effect.gen(function* () {
        yield* seed;
        const services = yield* Effect.context<
          KinIdentity.KinIdentity | McpSessionRegistry.McpSessionRegistry | SqlClient.SqlClient
        >();
        check = (threadId) =>
          Effect.gen(function* () {
            yield* inspectAtGate;
            refusals.push(yield* fullSessionRefusal(threadId));
            yield* resolveAgent(threadId).pipe(
              Effect.match({
                onFailure: (error) => calls.push(error.message),
                onSuccess: () => calls.push("allowed"),
              }),
            );
          }).pipe(Effect.provideContext(services));
        const queue = yield* KinEventQueue.KinEventQueue;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        const marks = (wakeupId: string) =>
          Effect.gen(function* () {
            const turn = { orgId, wakeupId };
            return {
              outsideRead: yield* outsideRead(turn),
              stamp: yield* outsideStamp(turn),
              sensitive: yield* turnSensitive(orgId, wakeupId),
            };
          });
        mark = Effect.gen(function* () {
          const [turn] = yield* sql<{ wakeupId: string }>`
            SELECT wakeup_id AS "wakeupId" FROM kin_wakeups WHERE status = 'running'`;
          const input = { orgId, wakeupId: turn!.wakeupId };
          if (outside) yield* markOutside(input, "web:example.invalid");
          if (sensitive) yield* sensitiveShown(input);
        }).pipe(Effect.provideContext(services), Effect.orDie);
        yield* queue.enqueue(yield* ownerSays("ask"));
        yield* Fiber.join(yield* run());
        const [first] = yield* sql<{ threadId: string; wakeupId: string }>`
          SELECT thread_id AS "threadId", wakeup_id AS "wakeupId" FROM kin_wakeups`;
        const threadId = ThreadId.make(first!.threadId);
        const projection = yield* threads.getThreadProjection(threadId);
        const { projectId } = projection.thread;
        const parent = projection.runs[0]!;
        const source = yield* marks(first!.wakeupId);
        assert.strictEqual(source.outsideRead, outside);
        assert.strictEqual(source.sensitive, sensitive);
        const task = yield* taskNotice(threadId, parent, "1");
        let noticeRunId: RunId | undefined;
        const dispatch = Effect.gen(function* () {
          const { run: noticeRun, message } = yield* task.dispatch;
          assert.isNotNull(parent.providerThreadId);
          assert.strictEqual(noticeRun.providerThreadId, parent.providerThreadId);
          noticeRunId = noticeRun.id;
          if (live) yield* Deferred.await(started);
          else
            yield* threads.waitForThread({
              projectId,
              threadId,
              runId: noticeRun.id,
              timeoutMs: 60_000,
            });
          return message;
        });
        let early: typeof source | undefined;
        const readClaim = Effect.gen(function* () {
          const [claim] = yield* sql<{ wakeupId: string }>`
            SELECT wakeup_id AS "wakeupId" FROM kin_wakeups
            WHERE status = 'running' AND run_id = ${noticeRunId!}`;
          early = yield* marks(claim!.wakeupId);
          if (timing === "local-marks") yield* sensitiveShown({ orgId, wakeupId: claim!.wakeupId });
        }).pipe(Effect.provideContext(services), Effect.orDie);
        if (startsDuringPreparation) {
          yield* queue.enqueue({
            _tag: "task.finished",
            orgId,
            agentId,
            eventId: event("late-task").eventId,
            receivedAt: yield* DateTime.now,
            dedupeKey: task.notice,
            provenance: { _tag: "system" },
            threadId,
            messageId: task.notice,
            taskIds: task.taskIds,
            chatId: KinChatId.make("owner-chat"),
          });
          inspectEarly = Effect.gen(function* () {
            assert.deepStrictEqual(
              yield* sql`SELECT run_id FROM kin_wakeups WHERE status = 'running'`,
              [{ run_id: null }],
            );
            yield* dispatch;
          }).pipe(Effect.asVoid, Effect.orDie);
          inspectAtGate = readClaim;
        } else {
          const taskWake = yield* TaskWake.make;
          yield* taskWake.enqueue(yield* dispatch);
          if (timing === "ends") yield* queue.enqueue(yield* ownerSays("batched-request"));
          if (timing === "exhausted")
            yield* sql`UPDATE kin_events SET attempts = 3 WHERE tag = 'task.finished'`;
          inspectEarly = readClaim;
          if (endsDuringPreparation) {
            inspectEarly = readClaim.pipe(
              Effect.andThen(Deferred.succeed(release, undefined)),
              Effect.andThen(
                Effect.suspend(() =>
                  threads.waitForThread({
                    projectId,
                    threadId,
                    runId: noticeRunId!,
                    timeoutMs: 60_000,
                  }),
                ),
              ),
              Effect.asVoid,
              Effect.orDie,
            );
          }
        }
        const readsBefore = wholeThreadReads.length;
        const fiber = yield* run();
        if (!live) yield* Deferred.await(started);
        if (startsDuringPreparation) yield* Deferred.await(registered);
        if (!endsDuringPreparation) yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
        assert.strictEqual(wholeThreadReads.length, readsBefore, "no whole-history read");
        const wakeupRows = sql<{
          wakeupId: string;
          runId: string;
          status: string;
          carryJson: string;
        }>`
          SELECT wakeup_id AS "wakeupId", run_id AS "runId", status, carry_json AS "carryJson"
          FROM kin_wakeups
          ORDER BY started_at, wakeup_id`;
        const wakeups = yield* wakeupRows;
        if (endsDuringPreparation) {
          const pending = sql<{
            eventId: string;
            state: string;
            attempts: number;
            wakeupId: string | null;
          }>`
            SELECT event_id AS "eventId", state, attempts, wakeup_id AS "wakeupId" FROM kin_events
            WHERE tag = 'task.finished' OR event_id = 'batched-request' ORDER BY event_id`;
          const released = yield* pending;
          const exhausted = timing === "exhausted";
          assert.lengthOf(released, timing === "ends" ? 2 : 1);
          assert.deepStrictEqual(
            released.map(({ state, attempts, wakeupId }) => ({ state, attempts, wakeupId })),
            released.map(() => ({
              state: exhausted ? "failed" : "queued",
              attempts: exhausted ? 4 : 1,
              wakeupId: null,
            })),
          );
          assert.deepStrictEqual(early, source);
          assert.strictEqual(wakeups[1]!.status, "failed");
          if (exhausted) assert.deepStrictEqual(outcomes, ["gave_up"]);
          assert.strictEqual(wakeups[1]!.runId, noticeRunId);
          if (timing === "local-marks")
            assert.isTrue(yield* turnSensitive(orgId, wakeups[1]!.wakeupId));
          assert.lengthOf((yield* threads.getThreadProjection(threadId)).runs, 2);
          const eventIds = released.map(({ eventId }) => eventId);
          const eventStamps = yield* sql`
            SELECT outside_from FROM kin_event_outside WHERE org_id = ${orgId}
              AND event_id IN ${sql.in(eventIds)}`;
          const stamp = yield* inheritOutside({
            orgId,
            wakeupId: "fresh-probe",
            eventIds,
          });
          assert.deepStrictEqual({ eventStamps, stamp }, { eventStamps: [], stamp: undefined });
          if (timing === "ends") {
            yield* Fiber.join(yield* run());
            const retry = (yield* wakeupRows).at(-1)!;
            assert.strictEqual(retry.status, "completed");
            const result = yield* threads.getThreadProjection(threadId);
            const fresh = result.runs.find((run) => run.id === retry.runId)!;
            assert.isTrue(fresh.freshContext);
            assert.notStrictEqual(fresh.providerThreadId, parent.providerThreadId);
            assert.isFalse(yield* outsideRead({ orgId, wakeupId: retry.wakeupId }));
            assert.isTrue(
              result.turnItems.some(
                (item) =>
                  item.runId === fresh.id &&
                  item.type === "assistant_message" &&
                  item.text === "Completed the request.",
              ),
            );
            assert.deepStrictEqual(
              yield* pending,
              released.map(({ eventId }) => ({
                eventId,
                state: "done",
                attempts: 1,
                wakeupId: retry.wakeupId,
              })),
            );
          }
          return;
        }
        assert.deepStrictEqual(
          wakeups.map((row) => row.status),
          ["completed", "completed"],
        );
        const runs = (yield* threads.getThreadProjection(threadId)).runs.toSorted(
          (a, b) => a.ordinal - b.ordinal,
        );
        assert.deepStrictEqual(
          runs.map((entry) => entry.userMessageId),
          [
            KinIdentity.wakeupMessageId(KinWakeupId.make(wakeups[0]!.wakeupId)),
            task.notice,
            ...(live ? [] : [KinIdentity.wakeupMessageId(KinWakeupId.make(wakeups[1]!.wakeupId))]),
          ],
        );
        assert.strictEqual(wakeups[1]!.runId, live ? noticeRunId : runs[2]!.id);
        if (startsDuringPreparation)
          assert.strictEqual(
            decodeCarryStamp(wakeups[1]!.carryJson).sessionStart,
            decodeCarryStamp(wakeups[0]!.carryJson).sessionStart,
          );
        if (!live) {
          assert.isTrue(runs[2]!.freshContext);
          assert.notStrictEqual(runs[2]!.providerThreadId, parent.providerThreadId);
        }
        assert.deepStrictEqual(calls, ["allowed"]);
        assert.deepStrictEqual(
          { early, marks: yield* marks(wakeups[1]!.wakeupId), refusals },
          {
            early: live ? source : undefined,
            marks: live ? source : { outsideRead: false, stamp: undefined, sensitive: false },
            refusals: [live && outside ? SESSION_REFUSAL.outside : undefined],
          },
        );
        assert.deepStrictEqual(
          yield* sql`SELECT state FROM kin_events WHERE tag = 'task.finished'`,
          [{ state: "done" }],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          harnessWith(
            {
              onTurn,
              prepare,
              wholeThreadReads,
              ...(timing === "ends" ? { replyText: "Completed the request." } : {}),
            },
            Layer.merge(
              failureBridge,
              Layer.effect(
                KinLeadRegistry.KinLeadRegistry,
                Effect.map(KinLeadRegistry.KinLeadRegistry, (registry) => ({
                  ...registry,
                  register: (threadId, turn) =>
                    registry
                      .register(threadId, turn)
                      .pipe(
                        Effect.tap(() =>
                          turns === 2 ? Deferred.succeed(registered, undefined) : Effect.void,
                        ),
                      ),
                })),
              ).pipe(Layer.provide(KinLeadRegistry.layer)),
            ),
          ),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect.each(["chain", "fresh", "steer", "other agent"] as const)(
    "finished task history: %s",
    (scenario) =>
      Effect.gen(function* () {
        let onTurn: Effect.Effect<void> = Effect.void;
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const sink = yield* EventSink.EventSinkV2;
          const taskWake = yield* TaskWake.make;
          yield* wake("first", "owner-chat");
          const [first] = yield* sql<{ wakeupId: KinWakeupId; threadId: ThreadId }>`
            SELECT wakeup_id AS "wakeupId", thread_id AS "threadId" FROM kin_wakeups`;
          const { wakeupId, threadId } = first!;
          const thread = yield* threads.getThreadProjection(threadId);
          const firstRun = thread.runs[0]!;
          const projectId = thread.thread.projectId;
          const mark = markOutside({ orgId, wakeupId }, "web:example.invalid");
          const changeBinding = Effect.fn("test.changeBinding")(function* (
            run: OrchestrationV2Run,
            providerThreadId: OrchestrationV2Run["providerThreadId"],
          ) {
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`binding:${run.id}`),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: yield* DateTime.now,
                  payload: { ...run, providerThreadId },
                },
              ],
            });
          });
          const take = Effect.fn("test.take")(function* (
            parent: OrchestrationV2Run,
            key: string,
            expected: boolean,
          ) {
            const started = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            onTurn = Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
            const task = yield* taskNotice(threadId, parent, key);
            const { run: noticeRun, message } = yield* task.dispatch;
            yield* Deferred.await(started);
            yield* taskWake.enqueue(message);
            const fiber = yield* run();
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(fiber);
            onTurn = Effect.void;
            const [claim] = yield* sql<{ wakeupId: string }>`
              SELECT wakeup_id AS "wakeupId" FROM kin_wakeups WHERE run_id = ${noticeRun.id}`;
            assert.isDefined(claim, "the finished-task run was claimed");
            assert.strictEqual(yield* outsideRead({ orgId, wakeupId: claim!.wakeupId }), expected);
            return (yield* threads.getThreadProjection(threadId)).runs.find(
              (run) => run.id === noticeRun.id,
            )!;
          });
          if (scenario === "chain") {
            yield* mark;
            const second = yield* take(firstRun, "one", true);
            // Historical provider bindings can be absent; the resumed history still owns both runs.
            yield* changeBinding(firstRun, null);
            yield* changeBinding(second, null);
            yield* take({ ...second, providerThreadId: null }, "two", true);
          } else if (scenario === "fresh" || scenario === "steer") {
            if (scenario === "fresh") yield* mark;
            yield* wake("fresh", "owner-chat");
            const fresh = (yield* threads.getThreadProjection(threadId)).runs.at(-1)!;
            assert.isTrue(fresh.freshContext);
            if (scenario === "fresh") {
              yield* changeBinding(firstRun, fresh.providerThreadId);
              yield* take(fresh, "after-fresh", false);
            } else {
              // A late steer is attributed to its old wake-up even after another root started.
              onTurn = mark.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
              const steer = yield* threads.sendToThread({
                commandId: CommandId.make("late-steer"),
                projectId,
                threadId,
                mode: "queue",
                messageId: MessageId.make(KinIdentity.steerMessageId(wakeupId, 1)),
                text: "Late steer",
                attachments: [],
                createdBy: "system",
                creationSource: "server",
              });
              yield* threads.waitForThread({
                projectId,
                threadId,
                runId: steer.run.id,
                timeoutMs: 60_000,
              });
              assert.isTrue(yield* outsideRead({ orgId, wakeupId }));
              yield* take(steer.run, "after-steer", true);
            }
          } else {
            const otherAgent = KinAgentId.make("other-lead");
            const otherWake = KinWakeupId.make("other-wake");
            const other = yield* (yield* ThreadLaunch.ThreadLaunchService).launch({
              commandId: CommandId.make("other-launch"),
              projectId,
              title: "Other lead",
              modelSelection: thread.thread.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: {
                messageId: MessageId.make(KinIdentity.wakeupMessageId(otherWake)),
                text: "Other wake",
                attachments: [],
              },
              createdBy: "system",
              creationSource: "server",
            });
            yield* sql`INSERT INTO kin_agents
              (agent_id, org_id, display_name, role, owner_person_id, created_at)
              SELECT ${otherAgent}, org_id, 'Other Lead', role, owner_person_id, created_at
              FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
            yield* sql`INSERT INTO kin_leads
              (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
              SELECT ${otherAgent}, org_id, 'Other Lead', level_since, models_json,
                worker_projects_json, owner_chat_id
              FROM kin_leads WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
            yield* sql`INSERT INTO kin_wakeups
              (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids)
              VALUES (${otherWake}, ${orgId}, ${otherAgent}, ${other.threadId},
                ${other.projection.runs[0]!.id}, 'test', 0, 'completed', '[]')`;
            yield* markOutside({ orgId, wakeupId: otherWake }, "web:example.invalid");
            yield* take(firstRun, "foreign", false);
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(harness({ onTurn: () => Effect.suspend(() => onTurn) })),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("answers a steer the provider rejects once, in a run the same wake-up adopts", () =>
    Effect.gen(function* () {
      const holdRunning = yield* Deferred.make<void>();
      let onSteer: (input: {
        readonly providerTurnId: string;
      }) => Effect.Effect<void, ProviderAdapterSteerRunError> = () => Effect.void;
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        // The turn ends as the steer reaches the provider, which then refuses it.
        onSteer = (input) =>
          Effect.gen(function* () {
            const ended = yield* threads.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider-turn.updated" &&
                  event.payload.id === input.providerTurnId &&
                  event.payload.completedAt !== null,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.orDie,
              Effect.forkChild,
            );
            yield* Deferred.succeed(holdRunning, undefined);
            yield* Fiber.join(ended);
            return yield* new ProviderAdapterSteerRunError({
              driver: ProviderDriverKind.make("claudeAgent"),
              providerThreadId: ProviderThreadId.make("native-1"),
              providerTurnId: ProviderTurnId.make(input.providerTurnId),
            });
          });
        yield* queue.enqueue(yield* ownerSays("ask"));
        const running = yield* threads.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const fiber = yield* run();
        yield* Fiber.join(running);
        yield* queue.enqueue(yield* ownerSays("again"));
        yield* Fiber.join(fiber);
        const [wakeup, ...others] = yield* sql<{
          wakeupId: string;
          threadId: string;
          status: string;
        }>`SELECT wakeup_id AS "wakeupId", thread_id AS "threadId", status FROM kin_wakeups`;
        assert.lengthOf(others, 0);
        assert.strictEqual(wakeup!.status, "completed");
        const wakeupId = KinWakeupId.make(wakeup!.wakeupId);
        const runs = (yield* threads.getThreadProjection(ThreadId.make(wakeup!.threadId))).runs;
        assert.deepStrictEqual(
          runs.map((entry) => [entry.userMessageId, entry.status]),
          [
            [KinIdentity.wakeupMessageId(wakeupId), "completed"],
            [KinIdentity.steerMessageId(wakeupId, 1), "completed"],
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT event_id, state, wakeup_id FROM kin_events ORDER BY event_id`,
          ["again", "ask"].map((id) => ({ event_id: id, state: "done", wakeup_id: wakeupId })),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(harness({ holdRunning, onSteer: (input) => onSteer(input) })),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "answers a message whose steer never reached the thread in exactly one later wake-up",
    () =>
      Effect.gen(function* () {
        const holdRunning = yield* Deferred.make<void>();
        const steering = yield* Deferred.make<void>();
        const fixture = { holdRunning, steering, steerFails: true };
        yield* Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const sql = yield* SqlClient.SqlClient;
          yield* queue.enqueue(yield* ownerSays("ask"));
          const running = yield* threads.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          const fiber = yield* run();
          yield* Fiber.join(running);
          yield* queue.enqueue(yield* ownerSays("again"));
          yield* Deferred.await(steering);
          yield* Deferred.succeed(holdRunning, undefined);
          yield* Fiber.join(fiber);
          const [first] = yield* sql<{ wakeupId: string; threadId: string }>`
          SELECT wakeup_id AS "wakeupId", thread_id AS "threadId" FROM kin_wakeups`;
          assert.deepStrictEqual(
            yield* sql`SELECT event_id, state FROM kin_events ORDER BY event_id`,
            [
              { event_id: "again", state: "queued" },
              { event_id: "ask", state: "done" },
            ],
          );
          yield* Fiber.join(yield* run());
          const wakeups = yield* sql<{ wakeupId: string; status: string }>`
          SELECT wakeup_id AS "wakeupId", status FROM kin_wakeups ORDER BY started_at, wakeup_id`;
          assert.deepStrictEqual(
            wakeups.map((entry) => entry.status),
            ["completed", "completed"],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT event_id, wakeup_id FROM kin_events WHERE state = 'done' ORDER BY event_id`,
            [
              { event_id: "again", wakeup_id: wakeups[1]!.wakeupId },
              { event_id: "ask", wakeup_id: first!.wakeupId },
            ],
          );
          const runs = (yield* threads.getThreadProjection(ThreadId.make(first!.threadId))).runs;
          assert.isFalse(
            runs.some((entry) => entry.userMessageId.startsWith("kin-steer-msg:")),
            "no steer reached the thread",
          );
          assert.deepStrictEqual(yield* queue.readyLeads(orgId), []);
        }).pipe(Effect.scoped, Effect.provide(harness(fixture)));
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("adopts a steer that lands after the turn, and lets its Kin tool calls through", () =>
    Effect.gen(function* () {
      const wholeThreadReads: Array<ThreadId> = [];
      const entered = yield* Deferred.make<void>();
      const hold = yield* Deferred.make<void>();
      const steering = yield* Deferred.make<void>();
      const calls: Array<string> = [];
      let check: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        const services = yield* Effect.context<
          KinIdentity.KinIdentity | McpSessionRegistry.McpSessionRegistry
        >();
        check = (threadId) =>
          resolveAgent(threadId).pipe(
            Effect.provideContext(services),
            Effect.match({
              onFailure: (error) => calls.push(error.message),
              onSuccess: () => calls.push("allowed"),
            }),
          );
        yield* queue.enqueue(yield* ownerSays("ask"));
        const fiber = yield* run();
        yield* Deferred.await(entered);
        // The turn has not started streaming, so the steer cannot join it.
        yield* queue.enqueue(yield* ownerSays("again"));
        yield* Deferred.await(steering);
        yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(wholeThreadReads, [], "the wake-up read no thread's whole history");
        const [wakeup, ...others] = yield* sql<{
          wakeupId: string;
          threadId: string;
          status: string;
        }>`
          SELECT wakeup_id AS "wakeupId", thread_id AS "threadId", status FROM kin_wakeups ORDER BY wakeup_id`;
        assert.lengthOf(others, 0);
        assert.strictEqual(wakeup!.status, "completed");
        const wakeupId = KinWakeupId.make(wakeup!.wakeupId);
        const runs = (yield* threads.getThreadProjection(ThreadId.make(wakeup!.threadId))).runs;
        assert.deepStrictEqual(
          runs.map((entry) => [entry.userMessageId, entry.status]),
          [
            [KinIdentity.wakeupMessageId(wakeupId), "completed"],
            [KinIdentity.steerMessageId(wakeupId, 1), "completed"],
          ],
        );
        // Both runs' Kin MCP calls resolve to the lead; before adoption the second was refused.
        assert.deepStrictEqual(calls, ["allowed", "allowed"]);
        assert.deepStrictEqual(
          yield* sql`SELECT event_id, state FROM kin_events ORDER BY event_id`,
          [
            { event_id: "again", state: "done" },
            { event_id: "ask", state: "done" },
          ],
        );
      }).pipe(
        Effect.provide(
          harness({
            entered,
            hold,
            steering,
            onTurn: ({ threadId }) => check(threadId),
            wholeThreadReads,
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "settles a turn that fails at start while a burst steers in, then answers each separately",
    () =>
      Effect.gen(function* () {
        const fixture = {
          entered: yield* Deferred.make<void>(),
          hold: yield* Deferred.make<void>(),
          failed: true,
        };
        const ids = Array.from({ length: 11 }, (_, n) => `m${String(n).padStart(2, "0")}`);
        const allSteered = yield* Deferred.make<void>();
        const steered = new Set<string>();
        const ended: Array<string> = [];
        const outcomes: Array<string> = [];
        const bridge = Layer.mock(KinReplyBridge)({
          lane: () =>
            Effect.succeedSome({
              chatId: KinChatId.make("owner-chat"),
              mode: "reply" as const,
              owed: true,
              voice: "text",
              leadName: "Lead",
            }),
          preparing: () => Effect.void,
          begin: () => Effect.void,
          complete: () => Effect.void,
          steered: Effect.fn("test.steered")(function* (_orgId, _wakeupId, steer) {
            for (const id of steer?.eventIds ?? []) steered.add(id);
            if (steered.size === ids.length - 1) yield* Deferred.succeed(allSteered, undefined);
          }),
          end: (input) => Effect.sync(() => void ended.push(input.wakeupId)),
          failed: (input) => Effect.sync(() => void outcomes.push(input.outcome)),
        });
        yield* Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const sql = yield* SqlClient.SqlClient;
          yield* queue.enqueue(yield* ownerSays("m00"));
          const fiber = yield* run();
          yield* Deferred.await(fixture.entered);
          for (const id of ids.slice(1)) yield* queue.enqueue(yield* ownerSays(id));
          yield* Deferred.await(allSteered);
          yield* Deferred.succeed(fixture.hold, undefined);
          yield* Fiber.join(fiber);
          const [first] = yield* sql<{ wakeupId: string; threadId: string; status: string }>`
          SELECT wakeup_id AS "wakeupId", thread_id AS "threadId", status FROM kin_wakeups`;
          assert.strictEqual(first!.status, "failed");
          assert.deepStrictEqual([...new Set(ended)], [first!.wakeupId]);
          assert.deepStrictEqual(outcomes, ["retrying"]);
          const projection = yield* threads.getThreadProjection(ThreadId.make(first!.threadId));
          assert.isFalse(projection.runs.some((entry) => entry.status === "queued"));
          assert.deepStrictEqual(yield* sql`SELECT DISTINCT state FROM kin_events ORDER BY state`, [
            { state: "queued" },
          ]);

          fixture.failed = false;
          yield* TestClock.adjust("15 seconds");
          for (const _id of ids) yield* Fiber.join(yield* run());
          assert.deepStrictEqual(
            yield* sql`SELECT status, event_ids FROM kin_wakeups
            WHERE org_id = ${orgId} ORDER BY started_at, wakeup_id`,
            [
              { status: "failed", event_ids: JSON.stringify(ids) },
              ...ids.map((id) => ({ status: "completed", event_ids: JSON.stringify([id]) })),
            ],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT event_id, state FROM kin_events WHERE org_id = ${orgId} ORDER BY event_id`,
            ids.map((id) => ({ event_id: id, state: "done" })),
          );
          assert.lengthOf(new Set(ended), ids.length + 1);
        }).pipe(Effect.scoped, Effect.provide(harness(fixture).pipe(Layer.provide(bridge))));
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("defers claims while an interrupted run's provider turn is unfinished", () =>
    Effect.gen(function* () {
      yield* seed;
      const queue = yield* KinEventQueue.KinEventQueue;
      const runner = yield* WakeupRunner.WakeupRunner;
      const sql = yield* SqlClient.SqlClient;
      yield* queue.enqueue(event("first"));
      yield* Fiber.join(yield* run());
      const threads = yield* ThreadManagement.ThreadManagementService;
      const [lead] = yield* sql<{ thread_id: string }>`SELECT thread_id FROM kin_leads`;
      const projection = yield* threads.getThreadProjection(ThreadId.make(lead!.thread_id));
      const sink = yield* EventSink.EventSinkV2;
      const turn = projection.providerTurns[0]!;
      const occurredAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("unfinished-run"),
            type: "run.updated",
            threadId: projection.thread.id,
            occurredAt,
            payload: { ...projection.runs[0]!, status: "interrupted" },
          },
          {
            id: EventId.make("unfinished-turn"),
            type: "provider-turn.updated",
            threadId: projection.thread.id,
            occurredAt,
            payload: { ...turn, status: "running", completedAt: null },
          },
        ],
      });
      yield* queue.enqueue(event("next"));
      const deferred = yield* runner.runOnce(orgId, agentId).pipe(Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(deferred);
      assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups`, [{ status: "completed" }]);
      assert.deepStrictEqual(
        yield* sql`SELECT state, attempts FROM kin_events WHERE event_id = 'next'`,
        [{ state: "queued", attempts: 0 }],
      );
      yield* sink.write({
        events: [
          {
            id: EventId.make("finished-turn"),
            type: "provider-turn.updated",
            threadId: projection.thread.id,
            occurredAt: yield* DateTime.now,
            payload: turn,
          },
        ],
      });
      yield* Fiber.join(yield* run());
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_wakeups`, 2);
    }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );

  it.effect(
    "holds a memory failure behind one notice and runs the held turn after memory returns",
    () =>
      Effect.gen(function* () {
        let blocked = true;
        const invalid = new Memory.MemoryCheckoutInvalid({
          orgId,
          operation: "sync",
          reason: "Unfinished Git operation",
        });
        const program = Effect.gen(function* () {
          yield* privateRequest("memory-held");
          const sql = yield* SqlClient.SqlClient;
          for (const _attempt of [1, 2, 3]) {
            assert.strictEqual((yield* Fiber.await(yield* run()))._tag, "Failure");
            assert.deepStrictEqual(
              yield* sql`SELECT state, attempts FROM kin_events WHERE org_id = ${orgId}`,
              [{ state: "queued", attempts: 0 }],
            );
          }
          const notices = sql`SELECT m.body FROM kin_messages m JOIN kin_widgets w
          ON w.org_id = m.org_id AND w.message_id = m.message_id
          WHERE m.org_id = ${orgId} AND w.type = 'host_trouble' ORDER BY m.message_id`;
          assert.deepStrictEqual(yield* notices, [
            { body: "Avalon Flow couldn't load saved memory, so Lead couldn't work." },
          ]);
          assert.deepStrictEqual(
            yield* sql`SELECT cause FROM kin_troubles WHERE org_id = ${orgId} AND closed_at IS NULL`,
            [{ cause: "memory" }],
          );
          blocked = false;
          yield* Fiber.join(yield* run());
          assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events WHERE org_id = ${orgId}`, [
            { state: "done" },
          ]);
          assert.lengthOf(yield* notices, 1);
          assert.deepStrictEqual(
            yield* sql`SELECT cause FROM kin_troubles WHERE org_id = ${orgId} AND closed_at IS NOT NULL`,
            [{ cause: "memory" }],
          );
        });
        yield* program.pipe(
          Effect.provide(
            harnessWith(
              {
                prepare: () =>
                  blocked
                    ? Effect.fail(invalid)
                    : Effect.succeed({
                        head: "abc",
                        indexAsOf: DateTime.makeUnsafe(0),
                        read: "/private/tmp",
                      }),
              },
              hostCare,
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "answers a cold Claude wake-up once when its first CLI exits before prompt delivery",
    () =>
      Effect.gen(function* () {
        const cli = makeFakeClaudeCli(true, true);
        const query = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner;
        const beforeTurn = Effect.fn("test.coldClaudeStart")(
          function* (input: ProviderAdapterV2TurnInput) {
            const opened = yield* query.open({
              threadId: input.threadId,
              providerSessionId: input.providerThread.providerSessionId!,
              options: {
                ...ClaudeAdapter.makeClaudeQueryOptions({
                  modelSelection: input.modelSelection,
                  nativeThreadId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                  title: "Lead",
                  resume: false,
                  cwd: null,
                  environment: { PATH: "/usr/bin" },
                  mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1:43123/mcp" } },
                }),
                pathToClaudeCodeExecutable: "/opt/claude/cli.js",
                spawnClaudeCodeProcess: cli.spawn,
              },
            });
            yield* opened
              .setModel(input.modelSelection.model)
              .pipe(Effect.ensuring(opened.close.pipe(Effect.ignore)));
          },
          (effect, input) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterTurnStartError({
                    cause,
                    driver: ProviderDriverKind.make("claudeAgent"),
                    runId: input.runId,
                    threadId: input.threadId,
                    providerThreadId: input.providerThread.id,
                  }),
              ),
            ),
        );
        yield* Effect.gen(function* () {
          yield* privateRequest("cold");
          const sql = yield* SqlClient.SqlClient;
          yield* Fiber.join(yield* run());
          assert.deepStrictEqual(
            yield* sql`SELECT status FROM kin_wakeups WHERE org_id = ${orgId}`,
            [{ status: "completed" }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT author_kind, body FROM kin_messages WHERE org_id = ${orgId} AND author_kind IN ('agent', 'system') ORDER BY seq`,
            [{ author_kind: "agent", body: "The fixture is ready." }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT cause FROM kin_troubles WHERE org_id = ${orgId}`,
            [],
          );
          assert.lengthOf(cli.spawns, 2);
        }).pipe(
          Effect.provide(
            harnessWith(
              { beforeTurn, replyText: "The fixture is ready." },
              ReplyBridge.layer.pipe(Layer.provide(chatLayers), Layer.provideMerge(hostCare)),
            ),
          ),
        );
      }).pipe(
        Effect.provide(ClaudeAdapter.layerQueryRunner.pipe(Layer.provide(PortScanner.layerTest))),
        Effect.provideService(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        provideDeterministicTestRuntime,
      ),
  );

  it.effect.each(["MemorySyncConflict", "MemoryCheckoutInvalid"] as const)(
    "fails and backs off %s without launching a provider",
    (tag) =>
      Effect.gen(function* () {
        const error =
          tag === "MemorySyncConflict"
            ? new Memory.MemorySyncConflict({ orgId, operation: "sync", reason: "fixture" })
            : new Memory.MemoryCheckoutInvalid({ orgId, operation: "checkout", reason: "fixture" });
        let notified = 0;
        yield* Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          yield* queue.enqueue(event("memory-failure"));
          const result = yield* Fiber.await(yield* run());
          assert.strictEqual(result._tag, "Failure");
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(yield* sql`SELECT state, attempts FROM kin_events`, [
            { state: "queued", attempts: 1 },
          ]);
          assert.deepStrictEqual(yield* sql`SELECT status, thread_id FROM kin_wakeups`, [
            { status: "failed", thread_id: null },
          ]);
          assert.strictEqual(notified, tag === "MemoryCheckoutInvalid" ? 1 : 0);
        }).pipe(
          Effect.provide(
            harness({ prepare: () => Effect.fail(error) }).pipe(
              Layer.provide(
                Layer.succeed(WakeupRunner.KinWakeupHooks, {
                  memoryCheckoutInvalid: () =>
                    Effect.sync(() => {
                      notified++;
                    }),
                }),
              ),
            ),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "clears temporary files at once when a wake-up fails for space and retries it once, telling the owner only when that fails too",
    () =>
      Effect.gen(function* () {
        const told: Array<string> = [];
        const full = new Memory.MemoryError({
          orgId,
          operation: "prepareWakeup",
          cause: PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "writeFile",
            pathOrDescriptor: "/tmp/kin-x/config",
            cause: Object.assign(new Error("ENOSPC"), { errno: -28, code: "ENOSPC" }),
          }),
        });
        const care = Layer.succeed(
          KinHostCare,
          KinHostCare.of({
            host: true,
            clean: () => Effect.die("cleaned through spaceFailed"),
            spaceFailed: () =>
              Effect.sync(() => {
                const first = !told.includes("clean out_of_space");
                if (first) told.push("clean out_of_space");
                return first;
              }),
            storageFailed: () => Effect.void,
            storageRecovered: () => Effect.void,
            devFullDisk: Effect.void,
            failed: (input) =>
              Effect.sync(() => {
                told.push(`notice ${input.cause} ${input.eventIds.join(",")}`);
                return true;
              }),
            succeeded: () => Effect.void,
            troubleOpen: () => Effect.succeed(false),
            causeFor: () => Effect.undefined,
            refresh: () => Effect.void,
            checkBackup: () => Effect.void,
            postOfflineNotice: () => Effect.die("no startup pass here"),
            status: () => Effect.die("not read here"),
            freeSpace: () => Effect.die("not tapped here"),
            backUpNow: () => Effect.die("not tapped here"),
            retry: () => Effect.die("not tapped here"),
          }),
        );
        yield* Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          const sql = yield* SqlClient.SqlClient;
          yield* queue.enqueue(event("space"));
          assert.strictEqual((yield* Fiber.await(yield* run()))._tag, "Failure");
          // Cleared, back in the queue at once, no attempt spent, nobody told.
          const firstAt = yield* Clock.currentTimeMillis;
          assert.deepStrictEqual(told, ["clean out_of_space"]);
          assert.deepStrictEqual(yield* sql`SELECT state, attempts FROM kin_events`, [
            { state: "queued", attempts: 0 },
          ]);
          assert.isAtMost(
            (yield* sql<{
              notBefore: number;
            }>`SELECT not_before AS "notBefore" FROM kin_events`)[0]!.notBefore,
            firstAt,
          );
          // Still full: the owner's notice, and the turn held for when there is space.
          assert.strictEqual((yield* Fiber.await(yield* run()))._tag, "Failure");
          const heldAt = yield* Clock.currentTimeMillis;
          assert.deepStrictEqual(told, ["clean out_of_space", "notice space space"]);
          assert.deepStrictEqual(
            yield* sql`SELECT state, attempts, not_before > ${heldAt} AS later FROM kin_events`,
            [{ state: "queued", attempts: 0, later: 1 }],
          );
        }).pipe(
          Effect.provide(harness({ prepare: () => Effect.fail(full) }).pipe(Layer.provide(care))),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect.each(["released", "shared", "releasing"] as const)(
    "expires retired leads' queued events and ends their durable thread registration (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const hold = yield* Deferred.make<void>();
        const releaseEntered = yield* Deferred.make<void>();
        const releaseHold = yield* Deferred.make<void>();
        const releaseDone = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          const sql = yield* SqlClient.SqlClient;
          yield* queue.enqueue(event("first"));
          const active = yield* run();
          yield* Deferred.await(entered);
          yield* queue.enqueue(event("retired"));
          const identity = yield* KinIdentity.KinIdentity;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const [lead] = yield* sql<{ thread_id: string }>`SELECT thread_id FROM kin_leads`;
          const threadId = ThreadId.make(lead!.thread_id);
          const projection = yield* threads.getThreadProjection(threadId);
          const credentials = yield* McpSessionRegistry.McpSessionRegistry;
          const issued = yield* credentials.issue({
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
          });
          const token = issued.config.authorizationHeader.slice(7);
          const caller = yield* credentials.resolve(token);
          assert.isDefined(caller);
          yield* identity.resolveAgent(caller!);
          yield* sql`UPDATE kin_agents SET retired_at = '2026-11-08T00:00:00.000Z' WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
          let stops = 0;
          let again = false;
          const retiringRunner = yield* WakeupRunner.WakeupRunner.pipe(
            Effect.provide(Layer.fresh(WakeupRunner.layer)),
            Effect.provideService(ThreadManagement.ThreadManagementService, {
              ...threads,
              forceStopThread: Effect.fn("test.forceStopThread")(function* (input) {
                stops++;
                const result = yield* threads.forceStopThread(input);
                if (!again) assert.strictEqual(result.outcome, stops === 1 ? outcome : "released");
                return result;
              }),
            }),
            Effect.provideService(KinIdentity.KinIdentity, {
              ...identity,
              endAgentThread: Effect.fn("test.endAgentThread")(function* (
                input: Parameters<typeof identity.endAgentThread>[0],
              ) {
                const projection = yield* threads
                  .getThreadProjection(input.threadId)
                  .pipe(Effect.orDie);
                assert.isTrue(identity.isAgentThread(input.threadId));
                for (const providerThread of projection.providerThreads)
                  if (providerThread.providerSessionId !== null)
                    assert.strictEqual(
                      yield* sessions.isLive(providerThread.providerSessionId),
                      outcome === "shared",
                    );
                return yield* identity.endAgentThread(input);
              }),
            }),
          );
          const firstPass = yield* retiringRunner.runOnce(orgId, agentId).pipe(Effect.forkChild);
          if (outcome === "releasing") {
            yield* Deferred.await(releaseEntered);
            yield* TestClock.adjust("10 seconds");
          }
          yield* Fiber.join(firstPass);
          assert.strictEqual(identity.isAgentThread(threadId), outcome === "releasing");
          if (outcome === "releasing") {
            assert.isTrue(identity.isAgentThread(threadId));
            assert.lengthOf(yield* sql`SELECT 1 FROM kin_agent_threads WHERE ended_at IS NULL`, 1);
            yield* Deferred.succeed(releaseHold, undefined);
            yield* Deferred.await(releaseDone);
          }
          yield* retiringRunner.runOnce(orgId, agentId);
          assert.strictEqual(stops, outcome === "releasing" ? 2 : 1);
          if (outcome === "shared") {
            assert.isTrue(
              yield* sessions.isLive(projection.providerThreads[0]!.providerSessionId!),
            );
            assert.isDefined(yield* credentials.resolve(token));
            const denied = yield* identity.resolveAgent(caller!).pipe(Effect.flip);
            assert.propertyVal(denied, "reason", "not_allowed");
            assert.strictEqual(denied.message, "Avalon Flow agent thread is not active.");
          }
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(active);
          assert.deepStrictEqual(
            yield* sql`SELECT state FROM kin_events WHERE event_id = 'retired'`,
            [{ state: "expired" }],
          );
          assert.strictEqual(
            (yield* sql`SELECT 1 FROM kin_agent_threads WHERE ended_at IS NULL AND org_id = ${orgId}`)
              .length,
            0,
          );
          assert.strictEqual((yield* sql`SELECT 1 FROM kin_wakeups`).length, 1);
          if (outcome === "releasing") return;
          // Restored, its next turn starts a fresh thread, since the ended one can't be
          // registered again, and the same runner retires it again on a second retirement.
          yield* sql`UPDATE kin_agents SET retired_at = NULL WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
          yield* queue.enqueue(event("restored"));
          yield* TestClock.adjust("20 seconds");
          yield* retiringRunner.runOnce(orgId, agentId);
          const [fresh] = yield* sql<{ thread_id: string }>`SELECT thread_id FROM kin_leads`;
          assert.notStrictEqual(fresh?.thread_id, threadId);
          assert.deepStrictEqual(
            yield* sql`SELECT state FROM kin_events WHERE event_id = 'restored'`,
            [{ state: "done" }],
          );
          again = true;
          yield* sql`UPDATE kin_agents SET retired_at = '2026-11-09T00:00:00.000Z' WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
          yield* retiringRunner.runOnce(orgId, agentId);
          assert.strictEqual(
            (yield* sql`SELECT 1 FROM kin_agent_threads WHERE ended_at IS NULL AND org_id = ${orgId}`)
              .length,
            0,
          );
        }).pipe(
          Effect.provide(
            harness({
              entered,
              hold,
              ...(outcome === "shared" ? { sharedWith: [ThreadId.make("sibling")] } : {}),
              ...(outcome === "releasing" ? { releaseEntered, releaseHold, releaseDone } : {}),
            }),
          ),
        );
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "recovers other organizations while keeping a recovered active run claimed until completion",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const hold = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          yield* seed;
          const queue = yield* KinEventQueue.KinEventQueue;
          const sql = yield* SqlClient.SqlClient;
          const wakeupId = KinWakeupId.make("recovery-active");
          yield* queue.enqueue(event("active"));
          yield* TestClock.adjust("20 seconds");
          yield* Effect.scoped(queue.claim({ orgId, agentId, wakeupId, model: "test" }));
          const launch = yield* ThreadLaunch.ThreadLaunchService;
          const sent = yield* launch.launch({
            commandId: CommandId.make(`kin-wakeup:${wakeupId}`),
            projectId: ProjectId.make("kin:org"),
            title: "Lead",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-4-6",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`kin-wakeup-msg:${wakeupId}`),
              text: "Wake up",
              attachments: [],
            },
            createdBy: "system",
            creationSource: "server",
          });
          yield* sql`UPDATE kin_leads SET thread_id = ${sent.threadId} WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
          yield* sql`UPDATE kin_wakeups SET thread_id = ${sent.threadId} WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
          yield* Deferred.await(entered);
          yield* sql`INSERT INTO kin_orgs VALUES ('other-org', 'Other', '2026-11-08T00:00:00.000Z')`;
          yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
            VALUES ('other-owner', 'other-org', 'owner', 'Owner', '2026-11-08T00:00:00.000Z')`;
          yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
            VALUES ('other-lead', 'other-org', 'Lead', 'lead', 'other-owner', '2026-11-08T00:00:00.000Z')`;
          yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at)
            VALUES ('other-chat', 'other-org', 'team_group', 0, '2026-11-08T00:00:00.000Z')`;
          yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
            SELECT 'other-lead', 'other-org', 'Lead', 0, models_json, '[]', 'other-chat' FROM kin_leads WHERE agent_id = ${agentId}`;
          yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, status, event_ids)
            VALUES ('other-abandoned', 'other-org', 'other-lead', 'test', 0, 'running', '[]')`;
          const reconciled = yield* Deferred.make<void>();
          const runner = yield* WakeupRunner.WakeupRunner.pipe(
            Effect.provide(Layer.fresh(WakeupRunner.layer)),
            Effect.provideService(KinEventQueue.KinEventQueue, {
              ...queue,
              requeueUnfinished: Effect.fn("test.requeueUnfinished")(function* (org, wakeup) {
                const count = yield* queue.requeueUnfinished(org, wakeup);
                yield* Deferred.succeed(reconciled, undefined);
                return count;
              }),
            }),
          );
          const recovered = yield* runner.recover.pipe(Effect.forkChild);
          yield* Deferred.await(reconciled);
          assert.deepStrictEqual(
            yield* sql`SELECT status FROM kin_wakeups WHERE wakeup_id = 'other-abandoned'`,
            [{ status: "interrupted" }],
          );
          yield* sql`DELETE FROM kin_wakeups WHERE wakeup_id = 'other-abandoned'`;
          assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events`, [{ state: "claimed" }]);
          assert.isUndefined(recovered.pollUnsafe());
          yield* Deferred.succeed(hold, undefined);
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          yield* Fiber.join(recovered);
          assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups`, [
            { status: "completed" },
          ]);
          yield* runner.recover;
          assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events`, [{ state: "done" }]);
        }).pipe(Effect.provide(harness({ entered, hold })));
      }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("launches other leads while the org loop still waits on a recovered run", () =>
    Effect.gen(function* () {
      const holdRunning = yield* Deferred.make<void>();
      const enteredThreads = yield* Queue.unbounded<ThreadId>();
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        const wakeupId = KinWakeupId.make("left-running");
        yield* queue.enqueue(event("recovered"));
        yield* TestClock.adjust("20 seconds");
        // A wake-up a previous process left running, its provider run still going.
        yield* Effect.scoped(queue.claim({ orgId, agentId, wakeupId, model: "test" }));
        const sent = yield* (yield* ThreadLaunch.ThreadLaunchService).launch({
          commandId: CommandId.make(`kin-wakeup:${wakeupId}`),
          projectId: ProjectId.make("kin:org"),
          title: "Lead",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-4-6",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: MessageId.make(`kin-wakeup-msg:${wakeupId}`),
            text: "Wake up",
            attachments: [],
          },
          createdBy: "system",
          creationSource: "server",
        });
        yield* sql`UPDATE kin_leads SET thread_id = ${sent.threadId} WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
        yield* sql`UPDATE kin_wakeups SET thread_id = ${sent.threadId} WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
        assert.strictEqual(yield* Queue.take(enteredThreads), sent.threadId);
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
          SELECT 'lead-z', org_id, display_name, role, owner_person_id, created_at FROM kin_agents WHERE agent_id = 'lead'`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
          SELECT 'lead-z', org_id, name, level_since, models_json, worker_projects_json, owner_chat_id FROM kin_leads WHERE agent_id = 'lead'`;
        yield* queue.enqueue({ ...event("other"), agentId: KinAgentId.make("lead-z") });
        yield* (yield* WakeupRunner.WakeupRunner).start;
        yield* TestClock.adjust("20 seconds");
        assert.notStrictEqual(yield* Queue.take(enteredThreads), sent.threadId);
        assert.deepStrictEqual(
          yield* sql`SELECT agent_id FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'running' ORDER BY agent_id`,
          [{ agent_id: "lead" }, { agent_id: "lead-z" }],
        );
      }).pipe(
        Effect.provide(
          harness({
            holdRunning,
            onTurn: ({ threadId }) => Queue.offer(enteredThreads, threadId).pipe(Effect.asVoid),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect(
    "releases an organization paused during the quiet window without consuming an attempt",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const runner = yield* WakeupRunner.WakeupRunner;
        const sql = yield* SqlClient.SqlClient;
        yield* queue.enqueue(event("paused"));
        const fiber = yield* runner.runOnce(orgId, agentId).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        yield* sql`INSERT INTO kin_org_state (org_id, paused, paused_at, paused_by) VALUES (${orgId}, 1, 1000, 'owner')`;
        yield* TestClock.adjust("19 seconds");
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(yield* sql`SELECT state, attempts FROM kin_events`, [
          { state: "queued", attempts: 0 },
        ]);
        assert.deepStrictEqual(yield* sql`SELECT status, thread_id FROM kin_wakeups`, [
          { status: "released", thread_id: null },
        ]);
        yield* sql`UPDATE kin_org_state SET paused = 0, paused_at = NULL, paused_by = NULL WHERE org_id = ${orgId}`;
        yield* Fiber.join(yield* run());
        assert.deepStrictEqual(yield* sql`SELECT state FROM kin_events`, [{ state: "done" }]);
      }).pipe(Effect.provide(harness()), provideDeterministicTestRuntime),
  );

  it.effect("keeps an org loop alive after a one-shot defect", () =>
    Effect.gen(function* () {
      const failed = yield* Deferred.make<void>();
      const continued = yield* Deferred.make<void>();
      let calls = 0;
      yield* Effect.gen(function* () {
        yield* seed;
        const queue = yield* KinEventQueue.KinEventQueue;
        const runner = yield* WakeupRunner.WakeupRunner;
        yield* runner.start;
        yield* queue.enqueue(event("defect"));
        yield* TestClock.adjust("20 seconds");
        yield* Deferred.await(failed);
        yield* queue.enqueue(event("after-defect"));
        yield* TestClock.adjust("21 seconds");
        yield* Deferred.await(continued);
        assert.strictEqual(calls, 2);
      }).pipe(
        Effect.provide(
          harness({
            prepare: () =>
              Effect.gen(function* () {
                if (++calls === 1) {
                  yield* Deferred.succeed(failed, undefined);
                  return yield* Effect.die("one-shot defect");
                }
                yield* Deferred.succeed(continued, undefined);
                return yield* Effect.never;
              }),
          }),
        ),
      );
    }).pipe(provideDeterministicTestRuntime),
  );

  it.effect("contains Kin startup failures while building the non-Kin server runtime", () => {
    class Core extends Context.Service<Core, { readonly ready: boolean }>()(
      "t3/kin/lead/WakeupRunner.test/Core",
    ) {}
    return Effect.gen(function* () {
      yield* seed;
      const failing = KinLead.layer.pipe(
        Layer.provide(
          Layer.mock(KinIdentity.KinIdentity)({
            owner: { _tag: "person", orgId, personId: KinPersonId.make("owner") },
            isAgentThread: () => false,
            isLeadThread: () => false,
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ChatService.KinChatService)({}),
            Layer.mock(KinRecords.KinRecords)({}),
            Layer.mock(ChatHub.KinChatHub)({}),
            Layer.mock(LevelGate.KinLevelGate)({}),
            Layer.mock(Presence.KinPresence)({
              snapshot: () => Effect.succeed({ presence: [], drafts: [] }),
              lines: () => [],
            }),
            Layer.mock(Budget.KinBudget)({}),
            Layer.mock(KinStop.KinStop)({}),
            Layer.mock(KinEventQueue.KinEventQueue)({}),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(ServerSettings.ServerSettingsService)({}),
            Layer.mock(UsageService.UsageService)({}),
            Layer.mock(KinIssuedTokens.KinIssuedTokens)({}),
            Layer.mock(KinLeadPrompt)({ build: () => Effect.succeed("unused") }),
            Layer.mock(DocumentText.DocumentText)({}),
            ServerConfig.layerTest(process.cwd(), { prefix: "kin-startup-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.effect(MemoryConfig.MemoryConfig, Effect.die("invalid memory config")),
            Layer.mock(VcsProcess.VcsProcess)({}),
            NodeServices.layer,
          ),
        ),
      );
      assert.strictEqual((yield* Layer.build(failing).pipe(Effect.exit))._tag, "Failure");
      const runtime = Layer.mergeAll(
        Layer.succeed(Core, { ready: true }),
        KinLead.containStartup(failing),
      );
      const context = yield* Layer.build(runtime);
      assert.isTrue(Context.get(context, Core).ready);
      const defect = Layer.mergeAll(
        Layer.succeed(Core, { ready: true }),
        KinLead.containStartup(Layer.effectDiscard(Effect.die("Avalon Flow layer defect"))),
      );
      assert.isTrue(Context.get(yield* Layer.build(defect), Core).ready);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpSessionRegistryTestkit.layer,
          KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
        ),
      ),
    );
  });
});
