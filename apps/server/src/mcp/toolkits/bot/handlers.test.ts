import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type Bot,
  type BotFolder,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as BotMemory from "../../../orchestration-v2/BotMemory.ts";
import type { ActiveThreadListEntry } from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcp from "../../OrchestratorMcpService.ts";
import * as BotHandlers from "./handlers.ts";
import { BotToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:bot-caller");
const siteProjectId = ProjectId.make("project:site");
const botFolders: ReadonlyArray<BotFolder> = [
  { id: "build", projectId: siteProjectId, name: "Build" },
];
const bots: ReadonlyArray<Bot> = [
  { id: "atlas", name: "Atlas", role: "team lead" },
  { id: "forge", name: "Forge", role: "builder", folderId: "build" },
  { id: "launch", name: "launch", role: "Friday launch", members: ["atlas"] },
];

interface Recorded {
  readonly sent: Array<{ readonly threadId: ThreadId; readonly message: string }>;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
}

const chatOf = (id: string, botId: string, updatedAt: number): ActiveThreadListEntry => ({
  ...liveThreadShell(ThreadId.make(id)),
  botId,
  updatedAt: DateTime.makeUnsafe(updatedAt),
});

const callerLayer = (
  botId: string | null,
  chats: ReadonlyArray<ActiveThreadListEntry>,
  recorded: Recorded,
) =>
  Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:bot"),
      requestNamespace: "provider:bot",
      thread: {
        threadId,
        providerSessionId: "provider:bot",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ ...liveThreadShell(threadId), botId }),
      listProjectThreads: () => Effect.succeed(chats),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) => {
        recorded.launched.push(input);
        return Effect.succeed({
          threadId: ThreadId.make("thread:launched"),
          projection: undefined as never,
          resumed: false,
        });
      },
    }),
    Layer.mock(OrchestratorMcp.OrchestratorMcpService)({
      sendToThread: (_scope, input) => {
        recorded.sent.push({ threadId: input.threadId, message: input.message });
        return Effect.succeed({
          threadId: input.threadId,
          messageId: MessageId.make("message:sent"),
          runId: RunId.make("run:sent"),
          status: "running",
          delivery: "started",
        });
      },
    }),
    ServerSettings.layerTest({ bots, botFolders }),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(7)),
    ),
  );

const callTool = (
  botId: string | null,
  tool: "t3_bot_notes" | "t3_bot_message",
  params: Record<string, string>,
  chats: ReadonlyArray<ActiveThreadListEntry> = [],
  recorded: Recorded = { sent: [], launched: [] },
) =>
  Effect.gen(function* () {
    const toolkit = yield* BotToolkit;
    const parts = yield* toolkit
      .handle(tool, params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return parts.at(-1)?.result;
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(BotHandlers.layer).pipe(
        Layer.provideMerge(callerLayer(botId, chats, recorded)),
      ),
    ),
  );

const memoryLayer = BotMemory.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-notes-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("keeps a bot's notes across its chats, and a group's in its lead's", () =>
  Effect.gen(function* () {
    expect(yield* callTool("forge", "t3_bot_notes", {})).toEqual({ bot: "Forge", notes: "" });
    expect(yield* callTool("forge", "t3_bot_notes", { notes: "Uses Postgres 16." })).toEqual({
      bot: "Forge",
      notes: "Uses Postgres 16.",
    });
    expect(yield* callTool("forge", "t3_bot_notes", {})).toEqual({
      bot: "Forge",
      notes: "Uses Postgres 16.",
    });

    yield* callTool("launch", "t3_bot_notes", { notes: "Ship Friday." });
    expect(yield* callTool("atlas", "t3_bot_notes", {})).toEqual({
      bot: "Atlas",
      notes: "Ship Friday.",
    });

    expect(yield* callTool(null, "t3_bot_notes", {})).toMatchObject({ code: "invalid_request" });
    expect(yield* callTool("gone", "t3_bot_notes", { notes: "x" })).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("messages a bot in its latest chat", () =>
  Effect.gen(function* () {
    const recorded: Recorded = { sent: [], launched: [] };
    const chats = [
      chatOf("thread:forge-old", "forge", 1_000),
      chatOf("thread:forge-new", "forge", 2_000),
      chatOf("thread:atlas", "atlas", 3_000),
    ];
    const result = yield* callTool(
      "atlas",
      "t3_bot_message",
      { bot: "forge", message: "Build the page." },
      chats,
      recorded,
    );
    expect(result).toEqual({ bot: "Forge", threadId: "thread:forge-new" });
    expect(recorded.sent).toEqual([
      { threadId: ThreadId.make("thread:forge-new"), message: "Build the page." },
    ]);
    expect(recorded.launched).toEqual([]);
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("starts a bot's chat in its folder's project when it has none", () =>
  Effect.gen(function* () {
    const recorded: Recorded = { sent: [], launched: [] };
    const result = yield* callTool(
      "launch",
      "t3_bot_message",
      { bot: "Forge", message: "Build the page." },
      [],
      recorded,
    );
    expect(result).toEqual({ bot: "Forge", threadId: "thread:launched" });
    expect(recorded.launched).toMatchObject([
      {
        title: "Forge",
        botId: "forge",
        projectId: siteProjectId,
        initialMessage: { text: "Build the page.", senderThreadId: threadId },
      },
    ]);
  }).pipe(Effect.provide(memoryLayer)),
);

it.effect("refuses messaging an unknown bot or the caller's own", () =>
  Effect.gen(function* () {
    expect(
      yield* callTool("forge", "t3_bot_message", { bot: "Nobody", message: "Hi" }),
    ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("Atlas, Forge") });
    expect(
      yield* callTool("forge", "t3_bot_message", { bot: "Forge", message: "Hi" }),
    ).toMatchObject({ code: "invalid_request" });
  }).pipe(Effect.provide(memoryLayer)),
);
