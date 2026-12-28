import { assert, it } from "@effect/vitest";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import type { SlackMessageEvent } from "./eventMatch.ts";
import * as RoutineEventRouter from "./RoutineEventRouter.ts";

const task = (id: string, schedule: object, enabled = true) =>
  ({ id, enabled, schedule }) as unknown as ScheduledTask;

const message: SlackMessageEvent = {
  channel: "C1",
  user: "U1",
  text: "please deploy",
  ts: "10.1",
  mentionsBot: true,
  fromSelf: false,
  fromBot: false,
};

const withRouter = (
  tasks: ReadonlyArray<ScheduledTask>,
  body: (input: {
    readonly router: RoutineEventRouter.RoutineEventRouter["Service"];
    readonly triggered: Array<{ taskId: string; eventId: string; context: unknown }>;
    readonly sql: SqlClient.SqlClient;
  }) => Effect.Effect<void, SqlError.SqlError>,
) => {
  const triggered: Array<{ taskId: string; eventId: string; context: unknown }> = [];
  const scheduled = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
    list: () => Effect.succeed({ tasks } as never),
    triggerEvent: (input) =>
      Effect.sync(() => {
        triggered.push({ taskId: input.taskId, eventId: input.eventId, context: input.context });
        return { _tag: "started" as const, threadId: null };
      }),
  });
  return Effect.gen(function* () {
    const router = yield* RoutineEventRouter.RoutineEventRouter;
    const sql = yield* SqlClient.SqlClient;
    yield* body({ router, triggered, sql });
  }).pipe(
    Effect.provide(
      RoutineEventRouter.layer.pipe(
        Layer.provide(scheduled),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  );
};

it.effect("runs each matching Slack routine of that bot once, aimed at the message's thread", () =>
  withRouter(
    [
      task("mention", { type: "slack_mention", botId: "bot-1" }),
      task("keyword", { type: "slack_message", botId: "bot-1", channel: "C1", keyword: "deploy" }),
      task("other-bot", { type: "slack_mention", botId: "bot-2" }),
      task("paused", { type: "slack_mention", botId: "bot-1" }, false),
      task("no-match", { type: "slack_message", botId: "bot-1", channel: "C1", keyword: "x" }),
    ],
    ({ router, triggered }) =>
      Effect.gen(function* () {
        yield* router.slackMessage("bot-1", message);
        assert.deepEqual(
          triggered.map((entry) => [entry.taskId, entry.eventId]),
          [
            ["mention", "slack:C1:10.1"],
            ["keyword", "slack:C1:10.1"],
          ],
        );
        assert.deepEqual(triggered[0]!.context, {
          slack: { botId: "bot-1", channel: "C1", threadTs: "10.1" },
          hops: 0,
        });
      }),
  ),
);

it.effect("loop guards skip bot messages, deep chains and repeats, and record why", () =>
  withRouter(
    [
      task("strict", { type: "slack_mention", botId: "bot-1" }),
      task("bots-ok", { type: "slack_mention", botId: "bot-1", allowBots: true }),
    ],
    ({ router, triggered, sql }) =>
      Effect.gen(function* () {
        yield* router.slackMessage("bot-1", { ...message, fromBot: true, hops: 1 });
        yield* router.slackMessage("bot-1", { ...message, ts: "11.1", fromBot: true, hops: 3 });
        yield* router.slackMessage("bot-1", { ...message, ts: "12.1" });
        yield* router.slackMessage("bot-1", { ...message, ts: "13.1" });
        assert.deepEqual(
          triggered.map((entry) => [entry.taskId, entry.eventId]),
          [
            ["bots-ok", "slack:C1:10.1"],
            ["strict", "slack:C1:12.1"],
          ],
        );
        const skips = yield* sql<{ task_id: string; detail: string }>`
          SELECT task_id, detail FROM routine_trigger_skip WHERE reason = 'loop_guard'
          ORDER BY skip_id
        `;
        assert.deepEqual(
          skips.map((skip) => [skip.task_id, skip.detail]),
          [
            ["strict", "bot_message"],
            ["strict", "max_hops"],
            ["bots-ok", "max_hops"],
            ["bots-ok", "repeat"],
            ["strict", "repeat"],
            ["bots-ok", "repeat"],
          ],
        );
      }),
  ),
);

it.effect("runs mail routines for the bot's own mailbox, never for mail it sent", () =>
  withRouter(
    [task("invoices", { type: "gmail_received", botId: "bot-1", subjectContains: "invoice" })],
    ({ router, triggered }) =>
      Effect.gen(function* () {
        const mail = {
          id: "m-1",
          from: "ada@acme.com",
          subject: "Invoice 42",
          snippet: "Attached.",
          fromSelf: false,
          fromBot: false,
        };
        yield* router.mailReceived("bot-1", mail);
        yield* router.mailReceived("bot-1", { ...mail, id: "m-2", fromSelf: true });
        yield* router.mailReceived("bot-1", { ...mail, id: "m-3", subject: "Lunch" });
        assert.deepEqual(
          triggered.map((entry) => [entry.taskId, entry.eventId]),
          [["invoices", "gmail:m-1"]],
        );
      }),
  ),
);
