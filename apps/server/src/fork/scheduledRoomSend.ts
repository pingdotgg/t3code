// A scheduled task bound to a bots room the Bots panel opened (a keeper-less room, fork/workflows/BOTS.md "Schedules")
// sends its prompt the way the panel does, through `bots.send`: the room's thread starts no turn of its own, so the
// orchestrator refuses a message dispatched into it. ScheduledTaskService asks this first, and sends as usual when the
// thread isn't such a room.
import { BotsRequestError, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { roomThread } from "../../../../fork/workflows/lib/bot.mjs";
import * as BotsService from "../bots/BotsService.ts";
import { BOT_ROOM_THREAD_PREFIX } from "../bots/keeperlessRoomGuard.ts";
import { prefixUpperBound } from "../workflows/WorkflowStore.ts";

const ROOMS_PREFIX = "rooms/";
const ROOMS_END = prefixUpperBound(ROOMS_PREFIX);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class ScheduledRoomSend extends Context.Service<
  ScheduledRoomSend,
  {
    /**
     * Sends `text` to the bots of the keeper-less room whose thread is `threadId`, once per `idempotencyKey`, and
     * says whether it did: `false` for any other thread. A room the store no longer names is refused.
     */
    readonly send: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
      readonly idempotencyKey: string;
    }) => Effect.Effect<boolean, BotsRequestError>;
  }
>()("t3/fork/scheduledRoomSend") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const bots = yield* BotsService.BotsService;

  const projectOfRoom = Effect.fn("ScheduledRoomSend.projectOfRoom")(function* (
    threadId: ThreadId,
  ) {
    const rows = yield* sql<{ readonly key: string; readonly value_json: string }>`
      SELECT key, value_json FROM workflow_store
      WHERE ${sql.and([
        sql`key >= ${ROOMS_PREFIX}`,
        ...(ROOMS_END === null ? [] : [sql`key < ${ROOMS_END}`]),
      ])}
    `.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("ScheduledRoomSend.projectOfRoom failed to read rooms", { cause }),
      ),
      Effect.mapError(() => new BotsRequestError({ message: "The bots rooms couldn't be read." })),
    );
    for (const row of rows) {
      const room = Option.map(decodeJson(row.value_json), roomThread).pipe(Option.getOrNull);
      if (room !== null && room.threadId === threadId && room.keeper === false) {
        return row.key.slice(ROOMS_PREFIX.length);
      }
    }
    return null;
  });

  const send: ScheduledRoomSend["Service"]["send"] = Effect.fn("ScheduledRoomSend.send")(
    function* (input) {
      const project = yield* projectOfRoom(input.threadId);
      if (project === null) {
        if (!input.threadId.startsWith(BOT_ROOM_THREAD_PREFIX)) return false;
        return yield* new BotsRequestError({
          message:
            "This bots room is no longer its project's room: open the room again in the Bots panel and point the task at it.",
        });
      }
      yield* bots.send({ project, text: input.text, idempotencyKey: input.idempotencyKey });
      return true;
    },
  );

  return ScheduledRoomSend.of({ send });
});

export const layer = Layer.effect(ScheduledRoomSend, make);
