import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotInstructions from "./BotInstructions.ts";

const layer = BotInstructions.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const seedBot = Effect.fn("seedBot")(function* (id: string, instructions: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
      runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
      created_at, updated_at)
    VALUES (${id}, 'Helper', 'personal', 'owner', ${instructions}, 1, '{}', 'full-access', 'p',
      '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}', '{}', 1,
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
  `;
  const threadId = ThreadId.make(`thread:${id}`);
  yield* sql`
    INSERT INTO bot_conversation VALUES
      (${id}, 't3', 'main', ${threadId}, '{}', CURRENT_TIMESTAMP)
  `;
  return threadId;
});

const editInstructions = (id: string, instructions: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE bot SET instructions = ${instructions}, rules_rev = rules_rev + 1,
        updated_at = '2026-02-01T00:00:00.000Z'
      WHERE bot_id = ${id}
    `;
  });

it.effect("tells a live thread once, on its next turn, that its instructions changed", () =>
  Effect.gen(function* () {
    const store = yield* BotInstructions.BotInstructions;
    const threadId = yield* seedBot("bot:a", "Answer briefly.");

    // The first turn's system prompt already has the text, so it gets no note.
    assert.strictEqual(yield* store.turnNotice(threadId), "");
    assert.strictEqual(yield* store.turnNotice(threadId), "");

    yield* editInstructions("bot:a", "Answer in French.");
    const notice = yield* store.turnNotice(threadId);
    assert.include(notice, "Answer in French.");
    assert.include(notice, BotInstructions.BOT_INSTRUCTIONS_READ_TOOL_NAME);
    assert.notInclude(notice, "Answer briefly.");
    // Recorded, so the next turn carries no note.
    assert.strictEqual(yield* store.turnNotice(threadId), "");

    // Whitespace alone is not a change.
    yield* editInstructions("bot:a", "  Answer in French.\n");
    assert.strictEqual(yield* store.turnNotice(threadId), "");
  }).pipe(Effect.provide(layer)),
);

it.effect("reads only the calling thread's own bot, with what it last saw", () =>
  Effect.gen(function* () {
    const store = yield* BotInstructions.BotInstructions;
    const mine = yield* seedBot("bot:mine", "Mine.");
    const theirs = yield* seedBot("bot:theirs", "Theirs.");

    const before = yield* store.read(mine);
    assert.strictEqual(before.instructions, "Mine.");
    assert.strictEqual(before.seenRevision, null);
    assert.strictEqual(before.revision, BotInstructions.instructionsRevision("Mine."));
    assert.strictEqual((yield* store.read(theirs)).instructions, "Theirs.");

    yield* store.markSeen(mine, before.revision);
    yield* editInstructions("bot:mine", "Mine, updated.");
    const after = yield* store.read(mine);
    assert.strictEqual(after.instructions, "Mine, updated.");
    assert.strictEqual(after.seenRevision, before.revision);
    assert.notStrictEqual(after.revision, before.revision);
    assert.strictEqual(after.rulesRev, 2);
    assert.strictEqual(after.updatedAt, "2026-02-01T00:00:00.000Z");
    // Another bot's thread is untouched.
    assert.strictEqual((yield* store.read(theirs)).seenRevision, null);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses threads that are not an enabled bot's", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* BotInstructions.BotInstructions;
    const threadId = yield* seedBot("bot:off", "Off.");
    yield* sql`UPDATE bot SET enabled = 0 WHERE bot_id = 'bot:off'`;
    const disabled = yield* Effect.flip(store.read(threadId));
    assert.strictEqual(disabled.reason, "not-allowed");
    const plain = yield* Effect.flip(store.read(ThreadId.make("thread:plain")));
    assert.strictEqual(plain.reason, "not-allowed");
  }).pipe(Effect.provide(layer)),
);
