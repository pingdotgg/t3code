import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotRegistryService from "../registry/BotRegistryService.ts";
import * as BotSessionService from "./BotSessionService.ts";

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

describe("BotSessionService", () => {
  it.effect("atomically rotates main sessions and exposes the continuous conversation", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const sessions = yield* BotSessionService.BotSessionService;
        const bot = (yield* registry.createBot({ name: "Rotator" })).bot;

        const first = yield* sessions.startNewSession({
          botId: bot.id,
          threadId: ThreadId.make("thread-main-1"),
          title: "First",
        });
        assert.isNull(first.endedSession);
        const second = yield* sessions.startNewSession({
          botId: bot.id,
          threadId: ThreadId.make("thread-main-2"),
          title: "Second",
        });
        assert.strictEqual(second.endedSession?.id, first.session.id);
        assert.strictEqual(second.endedSession?.endReason, "new_session");
        assert.isNotNull(second.endedSession?.endedAt);

        const conversation = yield* sessions.getMainConversation({ botId: bot.id });
        assert.strictEqual(conversation.activeSessionId, second.session.id);
        assert.deepStrictEqual(
          conversation.sessions.map((session) => session.threadId),
          [ThreadId.make("thread-main-1"), ThreadId.make("thread-main-2")],
        );
      }),
    ),
  );

  it.effect(
    "supports multiple sequential sessions sharing one threadId with pendingFreshContext",
    () =>
      withTempServices(
        Effect.gen(function* () {
          const registry = yield* BotRegistryService.BotRegistryService;
          const sessions = yield* BotSessionService.BotSessionService;
          const bot = (yield* registry.createBot({ name: "InPlace" })).bot;
          const sharedThread = ThreadId.make("thread-shared-main");

          const first = yield* sessions.startNewSession({
            botId: bot.id,
            threadId: sharedThread,
          });
          assert.isUndefined(first.session.pendingFreshContext);
          assert.isFalse(yield* sessions.consumePendingFreshContext(sharedThread));

          const second = yield* sessions.startNewSession({
            botId: bot.id,
            threadId: sharedThread,
            markPendingFreshContext: true,
          });
          assert.notStrictEqual(second.session.id, first.session.id);
          assert.strictEqual(second.endedSession?.id, first.session.id);
          assert.strictEqual(second.session.threadId, sharedThread);
          assert.strictEqual(second.session.pendingFreshContext, true);

          const resolved = yield* sessions.getSessionByThreadId(sharedThread);
          assert.isTrue(Option.isSome(resolved));
          assert.strictEqual(Option.getOrThrow(resolved).id, second.session.id);
          assert.strictEqual(Option.getOrThrow(resolved).pendingFreshContext, true);

          assert.isTrue(yield* sessions.consumePendingFreshContext(sharedThread));
          assert.isFalse(yield* sessions.consumePendingFreshContext(sharedThread));
          const afterConsume = yield* sessions.getSessionByThreadId(sharedThread);
          assert.isUndefined(Option.getOrThrow(afterConsume).pendingFreshContext);
        }),
      ),
  );

  it.effect("resolves side and review sessions by thread id while default lists hide reviews", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const sessions = yield* BotSessionService.BotSessionService;
        const bot = (yield* registry.createBot({ name: "Threads" })).bot;
        const projectId = ProjectId.make("project-side");
        const sideThreadId = ThreadId.make("thread-side");
        const reviewThreadId = ThreadId.make("thread-review");

        const side = yield* sessions.attachSideSession({
          botId: bot.id,
          threadId: sideThreadId,
          projectId,
          title: "Project work",
        });
        const review = yield* sessions.registerReviewSession({
          botId: bot.id,
          threadId: reviewThreadId,
        });

        const sideLookup = yield* sessions.getSessionByThreadId(sideThreadId);
        assert.isTrue(Option.isSome(sideLookup));
        assert.strictEqual(Option.getOrThrow(sideLookup).projectId, projectId);
        const missing = yield* sessions.getSessionByThreadId(ThreadId.make("thread-missing"));
        assert.isTrue(Option.isNone(missing));

        const defaultList = yield* sessions.listSessions({ botId: bot.id, includeEnded: true });
        assert.deepStrictEqual(
          defaultList.sessions.map((session) => session.id),
          [side.id],
        );
        const reviewList = yield* sessions.listSessions({
          botId: bot.id,
          kind: "review",
          includeEnded: true,
        });
        assert.deepStrictEqual(
          reviewList.sessions.map((session) => session.id),
          [review.id],
        );
      }),
    ),
  );

  it.effect("paginates sessions with stable opaque cursors", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const sessions = yield* BotSessionService.BotSessionService;
        const sql = yield* SqlClient.SqlClient;
        const bot = (yield* registry.createBot({ name: "Pager" })).bot;
        const first = yield* sessions.startNewSession({
          botId: bot.id,
          threadId: ThreadId.make("pager-1"),
        });
        const second = yield* sessions.startNewSession({
          botId: bot.id,
          threadId: ThreadId.make("pager-2"),
        });
        const third = yield* sessions.startNewSession({
          botId: bot.id,
          threadId: ThreadId.make("pager-3"),
        });
        yield* sql`UPDATE bot_sessions SET started_at = '2026-01-01T00:00:00.000Z' WHERE id = ${first.session.id}`;
        yield* sql`UPDATE bot_sessions SET started_at = '2026-01-02T00:00:00.000Z' WHERE id = ${second.session.id}`;
        yield* sql`UPDATE bot_sessions SET started_at = '2026-01-03T00:00:00.000Z' WHERE id = ${third.session.id}`;

        const pageOne = yield* sessions.listSessions({
          botId: bot.id,
          includeEnded: true,
          limit: 2,
        });
        assert.deepStrictEqual(
          pageOne.sessions.map((session) => session.id),
          [third.session.id, second.session.id],
        );
        assert.isNotNull(pageOne.nextCursor);
        const pageTwo = yield* sessions.listSessions({
          botId: bot.id,
          includeEnded: true,
          limit: 2,
          cursor: pageOne.nextCursor ?? undefined,
        });
        assert.deepStrictEqual(
          pageTwo.sessions.map((session) => session.id),
          [first.session.id],
        );
        assert.isNull(pageTwo.nextCursor);
      }),
    ),
  );

  it.effect("searches FTS5 history safely by bot/project and excludes review sessions", () =>
    withTempServices(
      Effect.gen(function* () {
        const registry = yield* BotRegistryService.BotRegistryService;
        const sessions = yield* BotSessionService.BotSessionService;
        const sql = yield* SqlClient.SqlClient;
        const bot = (yield* registry.createBot({ name: "Searcher" })).bot;
        const otherBot = (yield* registry.createBot({ name: "Other" })).bot;
        const projectId = ProjectId.make("project-search");

        const main = yield* sessions.startNewSession({
          botId: bot.id,
          threadId: ThreadId.make("search-main"),
        });
        yield* sessions.indexHistoryTurn({
          sessionId: main.session.id,
          botId: bot.id,
          role: "user",
          text: "Remember that planner OR DROP means the release checklist.",
          occurredAt: "2026-01-01T00:00:00.000Z",
        });
        const side = yield* sessions.attachSideSession({
          botId: bot.id,
          threadId: ThreadId.make("search-side"),
          projectId,
        });
        yield* sessions.indexHistoryTurn({
          sessionId: side.id,
          botId: bot.id,
          role: "assistant",
          text: "Project planner OR DROP implementation detail.",
          occurredAt: "2026-01-02T00:00:00.000Z",
        });
        const other = yield* sessions.startNewSession({
          botId: otherBot.id,
          threadId: ThreadId.make("search-other"),
        });
        yield* sessions.indexHistoryTurn({
          sessionId: other.session.id,
          botId: otherBot.id,
          role: "user",
          text: "Other bot planner OR DROP text.",
          occurredAt: "2026-01-03T00:00:00.000Z",
        });
        const review = yield* sessions.registerReviewSession({
          botId: bot.id,
          threadId: ThreadId.make("search-review"),
        });
        yield* sessions.indexHistoryTurn({
          sessionId: review.id,
          botId: bot.id,
          role: "system",
          text: "Review planner OR DROP text that must stay hidden.",
          occurredAt: "2026-01-04T00:00:00.000Z",
        });
        yield* sql`
          INSERT INTO bot_history_entries (session_id, bot_id, role, text, occurred_at)
          VALUES (
            ${review.id}, ${bot.id}, 'system',
            'Directly indexed review planner OR DROP text that must stay hidden.',
            '2026-01-05T00:00:00.000Z'
          )
        `;

        const all = yield* sessions.searchHistory({
          botId: bot.id,
          query: "planner (OR) [DROP]!!",
        });
        assert.deepStrictEqual(
          all.hits.map((hit) => hit.session.id).sort(),
          [main.session.id, side.id].sort(),
        );
        assert.isTrue(all.hits.every((hit) => hit.session.kind !== "review"));
        assert.isTrue(all.hits.every((hit) => hit.excerpt.length > 0));

        const projectOnly = yield* sessions.searchHistory({
          botId: bot.id,
          projectId,
          query: "planner OR DROP",
        });
        assert.deepStrictEqual(
          projectOnly.hits.map((hit) => hit.session.id),
          [side.id],
        );

        const unsafeCharactersOnly = yield* sessions.searchHistory({
          botId: bot.id,
          query: '*** " OR NEAR/0 ()[]{}^~',
        });
        assert.deepStrictEqual(unsafeCharactersOnly.hits, []);
      }),
    ),
  );
});
