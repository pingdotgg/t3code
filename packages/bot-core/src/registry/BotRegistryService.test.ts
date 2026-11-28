import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { BotId, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { BOT_WORKSPACE_DIR_MODE } from "../constants.ts";
import * as BotSessionService from "../sessions/BotSessionService.ts";
import * as BotRegistryService from "./BotRegistryService.ts";
import { ensureBotRegistrySchema } from "./schema.ts";

const servicesLayer = (workspacesRootDir: string) =>
  Layer.provideMerge(
    Layer.mergeAll(BotRegistryService.layer, BotSessionService.layer),
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layerSecureRandom,
      NodeSqliteClient.layer({ filename: ":memory:" }),
      BotRegistryService.layerWorkspacesConfig(workspacesRootDir),
    ),
  );

const withTempServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspacesRootDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-bot-workspaces-",
    });
    return yield* effect.pipe(Effect.provide(servicesLayer(workspacesRootDir)));
  }).pipe(Effect.provide(NodeServices.layer));

describe("BotRegistryService", () => {
  it.effect("creates the registry schema idempotently", () =>
    withTempServices(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureBotRegistrySchema();
        yield* ensureBotRegistrySchema();
        const rows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE name IN (
            'bot_sections', 'bot_profiles', 'bot_project_bindings', 'bot_sessions',
            'bot_history_entries', 'bot_history_fts', 'bot_history_entries_ai',
            'bot_history_entries_ad', 'bot_history_entries_au'
          )
        `;
        assert.deepStrictEqual(rows.map((row) => row.name).sort(), [
          "bot_history_entries",
          "bot_history_entries_ad",
          "bot_history_entries_ai",
          "bot_history_entries_au",
          "bot_history_fts",
          "bot_profiles",
          "bot_project_bindings",
          "bot_sections",
          "bot_sessions",
        ]);
      }),
    ),
  );

  it.effect("keeps exactly one live primary bot and protects primary deletion", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const first = (yield* registry.createBot({ name: "First" })).bot;
        const second = (yield* registry.createBot({ name: "Second" })).bot;
        assert.isTrue(first.isPrimary);
        assert.isFalse(second.isPrimary);

        yield* registry.setPrimary({ botId: second.id });
        let bots = (yield* registry.listBots()).bots;
        assert.deepStrictEqual(
          bots.map((bot) => [bot.id, bot.isPrimary]),
          [
            [first.id, false],
            [second.id, true],
          ],
        );

        const deleteError = yield* registry.deleteBot({ botId: second.id }).pipe(Effect.flip);
        assert.strictEqual(deleteError._tag, "BotPrimaryDeleteError");

        yield* registry.setPrimary({ botId: first.id });
        const deleted = (yield* registry.deleteBot({ botId: second.id })).bot;
        assert.isNotNull(deleted.deletedAt);
        assert.isFalse(deleted.isPrimary);
        bots = (yield* registry.listBots()).bots;
        assert.deepStrictEqual(
          bots.map((bot) => [bot.id, bot.isPrimary]),
          [[first.id, true]],
        );
      }),
    ),
  );

  it.effect("unassigns bots when a section is deleted", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const section = (yield* registry.createSection({ name: "Operations" })).section;
        const bot = (yield* registry.createBot({ name: "Worker", sectionId: section.id })).bot;
        assert.strictEqual((yield* registry.getBot(bot.id)).sectionId, section.id);

        yield* registry.deleteSection({ sectionId: section.id });
        assert.isNull((yield* registry.getBot(bot.id)).sectionId);
        assert.deepStrictEqual((yield* registry.listSections()).sections, []);
      }),
    ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "creates dedicated workspaces with owner-only permissions",
    () =>
      withTempServices(
        Effect.gen(function* () {
          const registry = yield* BotRegistryService.BotRegistryService;
          const fileSystem = yield* FileSystem.FileSystem;
          const bot = (yield* registry.createBot({ name: "Private" })).bot;

          const stat = yield* fileSystem.stat(bot.workspacePath);
          assert.strictEqual(stat.type, "Directory");
          assert.strictEqual(stat.mode & 0o777, BOT_WORKSPACE_DIR_MODE);
        }),
      ),
  );

  it.effect("atomically replaces and deduplicates project bindings", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const bot = (yield* registry.createBot({ name: "Binder" })).bot;
        const one = ProjectId.make("project-one");
        const two = ProjectId.make("project-two");
        const three = ProjectId.make("project-three");

        const first = yield* registry.setProjectBindings({
          botId: bot.id,
          projectIds: [one, two, one],
        });
        assert.deepStrictEqual(
          first.bindings.map((binding) => binding.projectId),
          [one, two],
        );

        const replaced = yield* registry.setProjectBindings({
          botId: bot.id,
          projectIds: [three],
        });
        assert.deepStrictEqual(
          replaced.bindings.map((binding) => binding.projectId),
          [three],
        );
        assert.deepStrictEqual(
          (yield* registry.listProjectBindings({ botId: bot.id })).bindings.map(
            (binding) => binding.projectId,
          ),
          [three],
        );
      }),
    ),
  );

  it.effect("updates roster preferences and unread state reversibly", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const bot = (yield* registry.createBot({ name: "Roster" })).bot;
        yield* registry.setRosterPrefs({
          prefs: [{ botId: bot.id, pinned: true, hidden: true }],
        });
        let updated = yield* registry.getBot(bot.id);
        assert.isNotNull(updated.pinnedAt);
        assert.isTrue(updated.hidden);
        yield* registry.setUnread({ botId: bot.id, unread: true });
        assert.isTrue((yield* registry.getBot(bot.id)).unread);

        yield* registry.setRosterPrefs({
          prefs: [{ botId: bot.id, pinned: false, hidden: false }],
        });
        yield* registry.setUnread({ botId: bot.id, unread: false });
        updated = yield* registry.getBot(bot.id);
        assert.isNull(updated.pinnedAt);
        assert.isFalse(updated.hidden);
        assert.isFalse(updated.unread);
      }),
    ),
  );

  it("builds a deterministic prefix-cache-safe system note", () => {
    const bot = {
      id: BotId.make("bot-1"),
      name: "Lieu",
      description: "Handles operations.",
      instructions: "Be careful.",
      avatar: { shape: "circle", coverColor: "blue", faceColor: "white" },
      modelSelection: null,
      workspacePath: "/userdata/bot-workspaces/bot-1",
      sectionId: null,
      isPrimary: true,
      pinnedAt: null,
      hidden: false,
      unread: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    } as const;
    const first = BotRegistryService.buildBotSystemNote(bot, ["Linear", "Gmail"]);
    const second = BotRegistryService.buildBotSystemNote(bot, ["Gmail", "Linear", "Gmail"]);
    assert.strictEqual(first, second);
    assert.include(first, "You are Lieu");
    assert.include(first, "/userdata/bot-workspaces/bot-1");
    assert.include(first, "bot_service_search");
    assert.include(first, "platform owns memory");
    assert.include(first, "New session divider");
    assert.notMatch(first, /\d{4}-\d{2}-\d{2}T/);
    assert.notInclude(first, "OtherBot");
    assert.operator(first.split(/\s+/).length, "<", 280);
  });
});
