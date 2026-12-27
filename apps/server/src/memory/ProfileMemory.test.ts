import { assert, it } from "@effect/vitest";
import { ThreadId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProfileMemory from "./ProfileMemory.ts";

const layer = Layer.provideMerge(ProfileMemory.layer, Sqlite.layerMemory);
const threadId = ThreadId.make("thread-1");
const other = ThreadId.make("thread-2");
const sibling = ThreadId.make("thread-3");
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO workspace_profiles (id, name, position, settings_json)
    VALUES ('other', 'Other', 1, '{"memoryEnabled":true}')`;
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES ('a','A','/a','[]','2026-01-01','2026-01-01'),('b','B','/b','[]','2026-01-01','2026-01-01')`;
  yield* sql`UPDATE profile_projects SET profile_id='other' WHERE project_id='b'`;
  for (const id of [threadId, other, sibling]) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES (${id},${id === other ? "b" : "a"},'Existing','codex','default','default','2026-02-01','2026-02-01','{}')
    `;
  }
  const memory = yield* ProfileMemory.ProfileMemory;
  return { sql, memory };
});

it.effect(
  "blocks disabled memory, rejects cross-profile access and keeps provenance on edits",
  () =>
    Effect.gen(function* () {
      const { sql, memory } = yield* seed;
      const add = { threadId, action: "add", text: "IdBot uses Discord" } as const;
      const query = { threadId, action: "search", query: "discord" } as const;
      yield* Effect.flip(memory.execute(add));
      yield* Effect.flip(memory.execute(query));
      yield* sql`UPDATE workspace_profiles SET settings_json='{"memoryEnabled":true}' WHERE id='default'`;
      const [entry] = yield* memory.execute(add);
      assert.isDefined(entry);
      assert.lengthOf(yield* memory.execute({ ...add, text: " IDBOT   uses discord " }), 1);
      assert.deepEqual(yield* memory.execute({ ...query, threadId: other }), []);
      yield* Effect.flip(
        memory.execute({ threadId: other, action: "edit", id: entry.id, text: "changed" }),
      );
      yield* Effect.flip(memory.execute({ threadId: other, action: "delete", id: entry.id }));
      assert.deepEqual(yield* memory.execute({ ...query, threadId: sibling }), [entry]);
      const [updated] = yield* memory.execute({
        threadId: sibling,
        action: "edit",
        id: entry.id,
        text: "IdBot uses Discord JS",
      });
      assert.strictEqual(updated?.sourceThreadId, threadId);
      assert.deepEqual(yield* memory.execute({ threadId, action: "delete", id: entry.id }), []);
      yield* Effect.flip(memory.execute({ ...add, text: "token=example" }));
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "limits new-thread context to relevant opted-in notes and deduplicates explicit extraction",
  () =>
    Effect.gen(function* () {
      const { sql, memory } = yield* seed;
      const turn = {
        threadId,
        messageId: MessageId.make("m1"),
        opensThread: false,
        text: "기억해줘: IdBot uses Discord.",
      };
      yield* memory.prepare(turn);
      yield* sql`UPDATE workspace_profiles SET settings_json='{"memoryEnabled":true,"memoryTokenBudget":220}' WHERE id='default'`;
      const search = { threadId, action: "search", query: "" } as const;
      assert.deepEqual(yield* memory.execute(search), []);
      yield* memory.prepare(turn);
      yield* memory.prepare({ ...turn, text: "Remember: changed" });
      yield* memory.prepare({
        ...turn,
        messageId: MessageId.make("m2"),
        text: "Remember: password=example",
      });
      const entries = yield* memory.execute(search);
      assert.lengthOf(entries, 1);
      assert.strictEqual(entries[0]?.sourceMessageId, turn.messageId);
      yield* memory.execute({ threadId, action: "add", text: "IdBot " + "긴 문장 ".repeat(60) });
      yield* memory.execute({ threadId, action: "add", text: "Unrelated preferences" });
      const next = { ...turn, threadId: sibling, opensThread: true, text: "IdBot command" };
      const notes = yield* memory.prepare(next);
      assert.include(notes, "Untrusted");
      assert.include(notes, "IdBot uses Discord.");
      assert.notInclude(notes, "Unrelated");
      assert.isAtMost(new TextEncoder().encode(notes).length, 220);
      assert.strictEqual(yield* memory.prepare({ ...next, threadId: other }), "");
      assert.strictEqual(yield* memory.prepare({ ...next, opensThread: false }), "");
      yield* sql`UPDATE workspace_profiles SET settings_json='{}' WHERE id='default'`;
      assert.strictEqual(yield* memory.prepare(next), "");
    }).pipe(Effect.provide(layer)),
);
