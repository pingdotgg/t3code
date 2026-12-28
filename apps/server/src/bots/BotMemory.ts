import { BotError } from "@t3tools/contracts/bots";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TEAM_RELAY_BOT_CHANNEL } from "../teamRelay/wakeProof.ts";
import { askerMemoryFolder } from "./BotMemoryScope.ts";
import * as BotThreads from "./BotThreads.ts";
import { removePastedSecrets } from "./pastedSecrets.ts";
import { botToolAllowed, mcpToolName, T3_MCP_SERVER_NAME } from "./toolPolicy.ts";

interface Memory {
  readonly key: string;
  readonly fact: string;
}

export class BotMemory extends Context.Service<
  BotMemory,
  {
    readonly remember: (threadId: ThreadId, entry: Memory) => Effect.Effect<void, BotError>;
    readonly recall: (
      threadId: ThreadId,
      query: string,
    ) => Effect.Effect<ReadonlyArray<Memory>, BotError>;
    readonly forget: (threadId: ThreadId, key: string) => Effect.Effect<boolean, BotError>;
  }
>()("t3/bots/BotMemory") {}

const failed = (cause: unknown) =>
  new BotError({ reason: "failed", message: "Could not access bot memory.", cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* BotThreads.BotThreads;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const scopeFor = Effect.fn("BotMemory.scopeFor")(function* (
    threadId: ThreadId,
    action: "remember" | "recall" | "forget",
  ) {
    const bot = yield* threads.forThread(threadId).pipe(Effect.mapError(failed));
    if (
      !bot?.enabled ||
      !botToolAllowed(bot.toolPolicy, mcpToolName(T3_MCP_SERVER_NAME, `t3_bot_${action}`)) ||
      !(yield* settings.getSettings.pipe(Effect.mapError(failed))).botsEnabled
    ) {
      return yield* new BotError({
        reason: "not-allowed",
        message: "Bot memory is unavailable in this thread.",
      });
    }
    // A conversation can serve several people. Only the active turn identifies the caller.
    const { runs, thread } = yield* projections
      .getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running"],
      })
      .pipe(Effect.mapError(failed));
    if (thread.lineage.relationshipToParent === "subagent") {
      return yield* new BotError({
        reason: "not-allowed",
        message: "Bot memory is unavailable in this thread.",
      });
    }
    const [run] = runs;
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      run === undefined ||
      runs.length !== 1
    ) {
      return yield* new BotError({
        reason: "not-allowed",
        message: "Bot memory needs an active turn.",
      });
    }
    const asker = yield* threads
      .askerForMessage(threadId, run.userMessageId)
      .pipe(Effect.mapError(failed));
    if (
      bot.kind === "personal" &&
      asker.channel === TEAM_RELAY_BOT_CHANNEL &&
      !BotThreads.isVerifiedOwnerDmAsker(asker)
    ) {
      return yield* new BotError({
        reason: "not-allowed",
        message:
          "Bot memory is unavailable because the Messaging owner session is no longer verified.",
      });
    }
    return { botId: bot.botId, scope: askerMemoryFolder(asker) };
  });

  const remember: BotMemory["Service"]["remember"] = Effect.fn("BotMemory.remember")(function* (
    threadId,
    { key, fact },
  ) {
    const { botId, scope } = yield* scopeFor(threadId, "remember");
    const trimmedKey = key.trim();
    const trimmedFact = fact.trim();
    if (trimmedKey === "" || trimmedFact === "") {
      return yield* new BotError({
        reason: "invalid",
        message: "Provide both a memory key and a fact.",
      });
    }
    if (removePastedSecrets(`${trimmedKey}\n${trimmedFact}`).removed > 0) {
      return yield* new BotError({
        reason: "invalid",
        message: "Keep credentials out of bot memory.",
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO bot_memory (bot_id, scope, key, fact, updated_at)
      VALUES (${botId}, ${scope}, ${trimmedKey}, ${trimmedFact}, ${now})
      ON CONFLICT (bot_id, scope, key) DO UPDATE SET fact = excluded.fact, updated_at = excluded.updated_at
    `.pipe(Effect.mapError(failed));
  });

  const recall: BotMemory["Service"]["recall"] = Effect.fn("BotMemory.recall")(
    function* (threadId, query) {
      const { botId, scope } = yield* scopeFor(threadId, "recall");
      const trimmed = query.trim();
      return yield* sql<Memory>`
        SELECT key, fact FROM bot_memory
        WHERE bot_id = ${botId} AND scope = ${scope}
          AND (instr(lower(key), lower(${trimmed})) OR instr(lower(fact), lower(${trimmed})))
        ORDER BY updated_at DESC, key LIMIT 8
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed));
    },
  );

  const forget: BotMemory["Service"]["forget"] = Effect.fn("BotMemory.forget")(
    function* (threadId, key) {
      const { botId, scope } = yield* scopeFor(threadId, "forget");
      if (key === "") return false;
      // Retrying an exact deletion must never remove a different, similarly named fact.
      const rows = yield* sql`
        DELETE FROM bot_memory WHERE bot_id = ${botId} AND scope = ${scope} AND key = ${key}
        RETURNING key
      `.pipe(Effect.mapError(failed));
      return rows.length > 0;
    },
  );

  return BotMemory.of({ remember, recall, forget });
});

export const layer = Layer.effect(BotMemory, make);
