import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { BotId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Keybindings from "../keybindings.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotConfigChanges from "./BotConfigChanges.ts";
import * as BotService from "./BotService.ts";

const botId = BotId.make("bot:owner");
const threadId = ThreadId.make("thread:bot");
const runId = RunId.make("run:bot");

const harness = () => {
  const written: Array<unknown> = [];
  const layer = BotConfigChanges.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ServerSettings.layerTest({ fastWorktreeCheckout: false }),
        IdAllocator.layer,
        // Only the calls a settings change and its notice make; the rest have their own suites.
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadRecords: () =>
            Effect.succeed({
              runs: [
                {
                  id: runId,
                  status: "running",
                  providerThreadId: "provider-thread",
                  providerInstanceId: "codex",
                  rootNodeId: null,
                },
              ],
            }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(EventSink.EventSinkV2, {
          write: (input: { readonly events: ReadonlyArray<unknown> }) =>
            Effect.sync(() => void written.push(...input.events)),
        } as unknown as EventSink.EventSinkV2["Service"]),
        Layer.succeed(Keybindings.Keybindings, {} as Keybindings.Keybindings["Service"]),
        Layer.succeed(McpSignIn.McpSignIn, {} as McpSignIn.McpSignIn["Service"]),
        Layer.succeed(BotService.BotService, {} as BotService.BotService["Service"]),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
  );
  return { written, layer };
};

it.effect("logs a bot's settings change, tells its owner, and undoes it once", () => {
  const { written, layer } = harness();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    const changes = yield* BotConfigChanges.BotConfigChanges;

    const before = yield* settings.getSettings;
    const after = yield* settings.updateSettings({ fastWorktreeCheckout: true });
    const change = BotConfigChanges.settingsChange(before, after);
    const changeId = yield* changes.record({
      botId,
      botName: "Helper",
      threadId,
      asker: "t3:owner",
      area: "settings",
      summary: "fastWorktreeCheckout",
      before: change.before,
      after: change.after,
      undo: change.undo,
    });

    const audit = yield* sql<{ readonly kind: string; readonly ref: string }>`
      SELECT kind, ref FROM bot_audit WHERE bot_id = ${botId}
    `;
    assert.deepStrictEqual(
      audit.map((row) => [row.kind, row.ref]),
      [["config", changeId]],
    );
    assert.strictEqual(written.length, 1);
    const notice = JSON.stringify(written[0]);
    assert.include(notice, "Helper changed fastWorktreeCheckout.");
    assert.include(notice, changeId);

    const scopes: Array<unknown> = [];
    yield* changes.undo({ botId, changeId }, (patch) => Effect.sync(() => void scopes.push(patch)));
    assert.isFalse((yield* settings.getSettings).fastWorktreeCheckout);
    const undone = yield* sql<{ readonly outcome: string }>`
      SELECT outcome FROM bot_audit WHERE bot_id = ${botId} ORDER BY audit_id
    `;
    assert.deepStrictEqual(
      undone.map((row) => row.outcome),
      ["ok", "undone"],
    );
    assert.deepStrictEqual(scopes, [{ fastWorktreeCheckout: false }]);

    const again = yield* changes.undo({ botId, changeId }, () => Effect.void).pipe(Effect.result);
    assert.strictEqual(again._tag, "Failure");
  }).pipe(Effect.provide(layer));
});
