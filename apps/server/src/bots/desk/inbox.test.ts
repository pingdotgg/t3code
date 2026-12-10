import { BotId, BotRunId, ProjectId, ThreadId, type MessageSource } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { BotDatabase } from "../BotDatabase.ts";
import {
  BotRunService,
  BuiltInDesk,
  TopicBus,
  builtInDeskLayer,
  topicBusLayer,
} from "../contract/services.ts";
import { CanReadInboxSourceThread } from "./inbox.ts";

const inbox = "refresh.inbox";
const decidedTopic = "refresh.inbox.decided";
const page = { limit: 10 };
const botId = BotId.make("inbox-bot");
const runId = BotRunId.make("inbox-run");
const runThread = ThreadId.make("run-conversation");
const chatThread = ThreadId.make("chat-conversation");
const deletedThread = ThreadId.make("deleted-conversation");
const trigger = () => vi.fn(() => Effect.die("An Inbox action triggered a Bot."));

const withInbox = <A, E, R>(body: Effect.Effect<A, E, R>, triggerRun: ReturnType<typeof trigger>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "dd787-inbox-test-" });
    const services = Layer.mergeAll(
      builtInDeskLayer,
      topicBusLayer,
      Layer.mock(BotRunService)({ trigger: triggerRun }),
    ).pipe(
      Layer.provide(
        Layer.mock(ThreadManagementService)({
          getThreadTitles: (ids) =>
            Effect.succeed(
              Object.fromEntries(
                ids.filter((id) => id === runThread || id === chatThread).map((id) => [id, id]),
              ),
            ),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(dir, dir)),
    );
    return yield* body.pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

function publish(
  bus: TopicBus["Service"],
  title: string,
  source: MessageSource = { kind: "user" },
  detail = "Details",
) {
  return bus
    .emit(source, {
      topic: inbox,
      payload: { title, detail, basis: "Reviewed evidence", proposedAction: "Proceed" },
    })
    .pipe(Effect.map(({ message }) => message));
}

it.effect(
  "S14 commits each decision once, publishes complete host notices, and updates the pending count",
  () => {
    const triggerRun = trigger();
    return withInbox(
      Effect.gen(function* () {
        const desk = yield* BuiltInDesk;
        const bus = yield* TopicBus;
        const sql = yield* BotDatabase;
        const first = yield* publish(bus, "Release", { kind: "user" }, "x".repeat(65_440));
        const second = yield* publish(bus, "Renew");
        expect(
          yield* Effect.flip(publish(bus, "Too large", { kind: "user" }, "x".repeat(65_537))),
        ).toMatchObject({ _tag: "PayloadInvalidError" });
        expect(yield* desk.listInbox("pending", page)).toEqual([
          { message: second, decision: null },
          { message: first, decision: null },
        ]);
        expect(yield* desk.listInbox("pending", { beforeSeq: second.seq, limit: 1 })).toEqual([
          { message: first, decision: null },
        ]);

        const subscriber = yield* bus.subscribe(decidedTopic).pipe(
          Stream.take(2),
          Stream.tap((notice) =>
            desk
              .listInbox("decided", page)
              .pipe(
                Effect.tap((history) =>
                  Effect.sync(() => expect(history).toContainEqual(notice.payload)),
                ),
              ),
          ),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const counts = yield* Queue.unbounded<number>();
        yield* desk.pendingInboxCount().pipe(
          Stream.runForEach((count) => Queue.offer(counts, count)),
          Effect.forkChild({ startImmediately: true }),
        );
        expect(yield* Queue.take(counts)).toBe(2);

        const aborted = yield* Effect.flip(
          sql.withTransaction(
            desk.decide(first.id, { kind: "adopted" }).pipe(Effect.andThen(Effect.fail("abort"))),
          ),
        );
        expect(aborted).toBe("abort");
        expect(yield* bus.read(decidedTopic, page)).toEqual([]);
        expect(yield* desk.listInbox("decided", page)).toEqual([]);

        const adopted = yield* desk.decide(first.id, { kind: "adopted" });
        expect(adopted).toEqual({
          message: first,
          decision: { kind: "adopted", at: "1970-01-01T00:00:00.000Z" },
        });
        expect(yield* Queue.take(counts)).toBe(1);
        expect(
          yield* Effect.flip(desk.decide(second.id, { kind: "rejected", reason: " \n " })),
        ).toMatchObject({ _tag: "ReasonRequiredError", messageId: second.id });
        expect(yield* desk.listInbox("pending", page)).toEqual([
          { message: second, decision: null },
        ]);
        const rejected = yield* desk.decide(second.id, { kind: "rejected", reason: "No budget" });
        expect(rejected).toEqual({
          message: second,
          decision: { kind: "rejected", at: "1970-01-01T00:00:00.000Z", reason: "No budget" },
        });
        expect(yield* Queue.take(counts)).toBe(0);
        expect(yield* Effect.flip(desk.decide(first.id, { kind: "adopted" }))).toMatchObject({
          _tag: "AlreadyDecidedError",
          messageId: first.id,
        });

        const received = yield* Fiber.join(subscriber);
        expect(received).toMatchObject([
          { source: { kind: "host" }, topic: decidedTopic, dedupeKey: first.id, payload: adopted },
          {
            source: { kind: "host" },
            topic: decidedTopic,
            dedupeKey: second.id,
            payload: rejected,
          },
        ]);
        expect(yield* bus.read(decidedTopic, page)).toEqual(received);
        expect(yield* desk.listInbox("pending", page)).toEqual([]);
        expect(yield* desk.listInbox("decided", page)).toEqual([rejected, adopted]);
        expect(triggerRun).not.toHaveBeenCalled();
      }),
      triggerRun,
    );
  },
);

it.effect(
  "S22 resolves recorded sources without decisions and can still adopt when the source is deleted",
  () => {
    const triggerRun = trigger();
    return withInbox(
      Effect.gen(function* () {
        const sql = yield* BotDatabase;
        const bus = yield* TopicBus;
        const desk = yield* BuiltInDesk;
        yield* sql`
      INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
        credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
      VALUES (${botId}, 'Fixture', '{}', ${ProjectId.make("inbox-fixture")}, '{}', '[]',
        '["refresh.inbox"]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
    `;
        yield* sql`
      INSERT INTO bot_runs (id, bot_id, trigger_json, thread_id, started_at, status)
      VALUES (${runId}, ${botId}, '{"kind":"manual","by":"user"}', ${runThread},
        '2026-12-09T00:00:00.000Z', 'running')
    `;
        const fromRun = yield* publish(
          bus,
          "Run item",
          { kind: "bot_run", botId, botRunId: runId },
          "Read https://example.test/other-thread",
        );
        const fromChat = yield* publish(bus, "Chat item", { kind: "thread", threadId: chatThread });
        const fromDeleted = yield* publish(bus, "Deleted item", {
          kind: "thread",
          threadId: deletedThread,
        });
        const snapshot = yield* desk.listInbox("pending", page);
        expect(yield* Stream.runHead(desk.pendingInboxCount())).toEqual(Option.some(3));

        expect(yield* desk.sourceOf(fromRun.id)).toEqual({ kind: "thread", threadId: runThread });
        expect(yield* desk.sourceOf(fromChat.id)).toEqual({ kind: "thread", threadId: chatThread });
        expect(yield* desk.sourceOf(fromDeleted.id)).toEqual({ kind: "deleted" });
        expect(
          yield* desk
            .sourceOf(fromRun.id)
            .pipe(Effect.provideService(CanReadInboxSourceThread, false)),
        ).toEqual({ kind: "forbidden" });
        expect(yield* desk.listInbox("pending", page)).toEqual(snapshot);
        expect(yield* desk.listInbox("decided", page)).toEqual([]);
        expect(yield* Stream.runHead(desk.pendingInboxCount())).toEqual(Option.some(3));
        expect(yield* bus.read(decidedTopic, page)).toEqual([]);

        expect(yield* desk.decide(fromDeleted.id, { kind: "adopted" })).toMatchObject({
          message: fromDeleted,
          decision: { kind: "adopted" },
        });
        expect(yield* Stream.runHead(desk.pendingInboxCount())).toEqual(Option.some(2));
        expect(triggerRun).not.toHaveBeenCalled();
      }),
      triggerRun,
    );
  },
);
