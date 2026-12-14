import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ForkBotsListResult,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ForkBots from "../../../orchestration-v2/ForkBots.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const threadId = ThreadId.make("fork-bots-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("fork-bots-environment"),
  requestNamespace: "fork-bots-session",
  thread: {
    threadId,
    providerSessionId: "fork-bots-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "fork-bots", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fork-bots", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const bots = (listing: ForkBotsListResult) =>
  Layer.succeed(ForkBots.ForkBots, {
    list: Effect.succeed(listing),
    readBrief: () => Effect.undefined,
    readCharter: Effect.undefined,
  });

const withServer = (dispatched: Array<OrchestrationV2ServerCommand>, botId?: string) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        // A thread id starting with "bot:" is a bot thread.
        getThreadShell: (id) =>
          Effect.succeed({
            ...McpToolAccessTestkit.liveThreadShell(id),
            ...(id.startsWith("bot:") ? { botId: id.slice(4) } : {}),
          }),
        getProjectThreadRecords: ({ threadId: id }) => {
          const projection = McpToolAccessTestkit.idleThreadProjection(
            McpToolAccessTestkit.liveThreadShell(id),
          );
          return Effect.succeed({ ...projection, thread: { ...projection.thread, botId } });
        },
        dispatch: (command) => {
          dispatched.push(command);
          return Effect.succeed({ sequence: 1 } as never);
        },
      }),
    ),
  );

const organize = (args: Record<string, unknown>, listing: ForkBotsListResult) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server.callTool({ name: "t3_thread_organize", arguments: args }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(bots(listing)),
  );

const listing: ForkBotsListResult = {
  directory: "/bots",
  bots: [
    { id: "needs-you", name: "Needs you", path: "/bots/needs-you.md" },
    { id: "inbox", name: "inbox", path: "/bots/inbox.md" },
  ],
};

it.effect("set_bot and clear_bot dispatch thread.bot.set on the calling thread", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const set = yield* organize({ action: "set_bot", botId: "needs-you" }, listing);
    expect(set.isError).toBe(false);
    const cleared = yield* organize({ action: "clear_bot" }, listing);
    expect(cleared.isError).toBe(false);
    expect(dispatched).toMatchObject([
      { type: "thread.bot.set", threadId, botId: "needs-you" },
      { type: "thread.bot.set", threadId, botId: null },
    ]);
  }).pipe(Effect.provide(withServer(dispatched)));
});

it.effect("set_bot refuses a missing bot file and lists the available ids", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const missing = yield* organize({ action: "set_bot", botId: "gone" }, listing);
    expect(declaredFailure(missing)).toMatchObject({
      code: "invalid_request",
      message: "No bot file gone.md in /bots. Available bots: needs-you, inbox.",
    });
    const noId = yield* organize({ action: "set_bot" }, listing);
    expect(declaredFailure(noId)).toMatchObject({
      message: "set_bot requires botId. Available bots: needs-you, inbox.",
    });
    const off = yield* organize(
      { action: "set_bot", botId: "needs-you" },
      { directory: null, bots: [] },
    );
    expect(declaredFailure(off)).toMatchObject({
      message: expect.stringContaining("No bots directory is set"),
    });
    expect(dispatched).toEqual([]);
  }).pipe(Effect.provide(withServer(dispatched)));
});

it.effect("posts independent decisions in the calling thread without requiring a bot", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    // Codex asks for approval before calling an open-world tool, blocking even the question.
    for (const name of ["t3_ask_user", "t3_list_requests", "t3_update_request"]) {
      expect(
        server.tools.find((entry) => entry.tool.name === name)?.tool.annotations,
      ).toMatchObject({
        openWorldHint: false,
        destructiveHint: false,
      });
    }
    const open = yield* server.callTool({ name: "t3_list_requests", arguments: {} });
    expect(open.structuredContent).toEqual({ requests: [] });
    const result = yield* server.callTool({
      name: "t3_ask_user",
      arguments: {
        questions: [
          { header: "Audio", question: "Which intro?", context: "A is shorter.", options: [] },
          { header: "Cover", question: "Which photo?", context: "B has credits.", options: [] },
        ],
      },
    });
    expect(result.isError).toBe(false);
    expect(dispatched).toMatchObject([
      {
        type: "fork.inbox.record",
        threadId,
        session: scope.thread?.providerSessionId,
        change: { type: "ask" },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      requestIds: [expect.any(String), expect.any(String)],
    });
    const update = { requestId: "fork:inbox:example:0", revision: 1, withdrawReason: "Resolved" };
    const closed = yield* server.callTool({ name: "t3_update_request", arguments: update });
    expect(closed.structuredContent).toEqual({ requestId: update.requestId, open: false });
    expect(dispatched[1]).toMatchObject({
      type: "fork.inbox.record",
      threadId,
      session: scope.thread?.providerSessionId,
      change: { type: "update", ...update },
    });
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(Layer.merge(bots(listing), withServer(dispatched))),
  );
});

const reportStatus = (args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server.callTool({ name: "t3_bot_status", arguments: args }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(bots(listing)),
  );

it.effect("t3_bot_status reports the queue as items, with [] when nothing is open", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const items = [
      {
        id: "ARC-1",
        kind: "decide",
        summary: "Approve the queue view",
        due: "2026-12-05",
        question: "Ship the queue view as built?",
        context: "It lists every open item with its bot and due date.",
        options: [
          { label: "Ship it (Recommended)", description: "It covers every item." },
          { label: "Hold", description: "Wait for the mobile view." },
        ],
      },
      { id: "ARC-2", kind: "do", summary: "Reply to the venue" },
    ];
    const reported = yield* reportStatus({ items, status: "Two for you" });
    expect(reported.isError).toBe(false);
    yield* reportStatus({ items: [], status: "Nothing for you" });
    expect(dispatched).toMatchObject([
      { type: "thread.bot.report", threadId, items, status: "Two for you" },
      { type: "thread.bot.report", threadId, items: [], status: "Nothing for you" },
    ]);
  }).pipe(Effect.provide(withServer(dispatched, "needs-you")));
});

it.effect(
  "t3_bot_status needs items, refuses bare counts, long summaries and decides with no question",
  () => {
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    return Effect.gen(function* () {
      const counts = yield* Effect.flip(reportStatus({ asks: 2, status: "Two offers" }));
      expect(counts).toBeInstanceOf(McpSchema.InvalidParams);
      expect(String(counts.message)).toContain("items");
      const missing = yield* Effect.flip(reportStatus({ status: "Two offers" }));
      expect(String(missing.message)).toContain("Send `items`");
      const tooLong = yield* Effect.flip(
        reportStatus({ items: [{ id: "X", kind: "do", summary: "x".repeat(121) }], status: "" }),
      );
      expect(tooLong).toBeInstanceOf(McpSchema.InvalidParams);
      const bareDecide = yield* Effect.flip(
        reportStatus({
          items: [{ id: "X", kind: "decide", summary: "Go through the interview thread" }],
          status: "",
        }),
      );
      expect(String(bareDecide.message)).toContain("A `decide` needs");
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(withServer(dispatched, "needs-you")));
  },
);

it.effect("t3_bot_status refuses a thread with no bot", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const plain = yield* reportStatus({ items: [], status: "hi" });
    expect(declaredFailure(plain)).toMatchObject({
      code: "invalid_request",
      message: "This thread has no bot. Only a bot thread reports its status.",
    });
    expect(dispatched).toEqual([]);
  }).pipe(Effect.provide(withServer(dispatched)));
});

it.effect("set_owner hands a thread to a live bot thread, and clear_owner takes it back", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const set = yield* organize({ action: "set_owner", ownerThreadId: "bot:cfo" }, listing);
    expect(set.isError).toBe(false);
    const cleared = yield* organize({ action: "clear_owner" }, listing);
    expect(cleared.isError).toBe(false);
    const plain = yield* organize({ action: "set_owner", ownerThreadId: "thread:plain" }, listing);
    expect(declaredFailure(plain)).toMatchObject({
      message: "Thread thread:plain is not a live bot thread, so it cannot own threads.",
    });
    const missing = yield* organize({ action: "set_owner" }, listing);
    expect(declaredFailure(missing)).toMatchObject({
      message: expect.stringContaining("set_owner requires ownerThreadId"),
    });
    expect(dispatched).toMatchObject([
      { type: "thread.owner.set", threadId, ownerBotThreadId: "bot:cfo" },
      { type: "thread.owner.set", threadId, ownerBotThreadId: null },
    ]);
  }).pipe(Effect.provide(withServer(dispatched)));
});
