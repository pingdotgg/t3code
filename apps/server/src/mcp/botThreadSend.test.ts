import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotThreads from "../bots/BotThreads.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { assertBotMaySendTo } from "./botOrchestrationAccess.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { ownerTurnThreadsLayer } from "./McpToolAccess.testkit.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const userMessageId = MessageId.make("message:owner");
const ownersThread = ThreadId.make("thread:owner-work");

const seedBot = Effect.fn("seedBot")(function* (input: {
  readonly id: string;
  readonly kind?: "personal" | "team";
  readonly enabled?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
      runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
      created_at, updated_at)
    VALUES (${input.id}, 'Helper', ${input.kind ?? "personal"}, 'owner', '', 1, '{}',
      'full-access', 'p', '{"type":"root"}', '{"mcpServers":[],"allow":["*"],"deny":[]}', '{}',
      ${input.enabled === false ? 0 : 1}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
  const threadId = ThreadId.make(`thread:${input.id}`);
  yield* sql`
    INSERT INTO bot_conversation VALUES
      (${input.id}, 't3', 'main', ${threadId}, '{}', CURRENT_TIMESTAMP)
  `;
  return threadId;
});

const send = (
  caller: ThreadId | undefined,
  target: ThreadId,
  options: { readonly subagent?: boolean } = {},
) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => assertBotMaySendTo(scope, target)),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:test"),
          capabilities: new Set<never>(),
          issuedAt: 0,
          requestNamespace: "test",
          client: undefined,
          thread:
            caller === undefined
              ? undefined
              : {
                  threadId: caller,
                  providerSessionId: "session",
                  providerInstanceId,
                  ...(options.subagent ? { subagent: true } : {}),
                },
        }),
        ownerTurnThreadsLayer(userMessageId),
      ),
    ),
    Effect.result,
  );

const refused = (result: Effect.Success<ReturnType<typeof send>>) => {
  assert.strictEqual(result._tag, "Failure");
  if (result._tag === "Failure") assert.strictEqual(result.failure.code, "capability_denied");
};

const botLayer = BotThreads.layerWithProjections.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
);

describe("a bot sending to its owner's threads", () => {
  it.effect("lets any caller that is not a bot through untouched", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* send(undefined, ownersThread))._tag, "Success");
      assert.strictEqual(
        (yield* send(ThreadId.make("thread:plain"), ownersThread))._tag,
        "Success",
      );
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("lets a personal bot message its owner's thread when its owner asked", () =>
    Effect.gen(function* () {
      const bot = yield* seedBot({ id: "bot:personal" });
      assert.strictEqual((yield* send(bot, ownersThread))._tag, "Success");
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("refuses a turn its owner did not ask for", () =>
    Effect.gen(function* () {
      const threads = yield* BotThreads.BotThreads;
      const bot = yield* seedBot({ id: "bot:agent" });
      yield* threads.recordContinuation({
        threadId: bot,
        messageId: userMessageId,
        source: { creationSource: "mcp" },
      });
      refused(yield* send(bot, ownersThread));
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("refuses a team bot, a bot switched off, and a bot's helper", () =>
    Effect.gen(function* () {
      refused(yield* send(yield* seedBot({ id: "bot:team", kind: "team" }), ownersThread));
      refused(yield* send(yield* seedBot({ id: "bot:off", enabled: false }), ownersThread));
      refused(yield* send(yield* seedBot({ id: "bot:helped" }), ownersThread, { subagent: true }));
    }).pipe(Effect.provide(botLayer)),
  );

  it.effect("refuses another bot's thread, even on the owner's turn", () =>
    Effect.gen(function* () {
      const bot = yield* seedBot({ id: "bot:sender" });
      const other = yield* seedBot({ id: "bot:other" });
      refused(yield* send(bot, other));
    }).pipe(Effect.provide(botLayer)),
  );
});
