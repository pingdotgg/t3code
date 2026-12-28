/**
 * Routes Slack and mail events to the bot routines they trigger: each routine's filter, then the
 * loop guards every event trigger has (docs/bots.md, "Routines and operations"), then one run per
 * event. A tripped guard leaves a routine_trigger_skip row with reason `loop_guard`.
 */
import { isScheduledTaskEventSchedule, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { type MailEvent, matchGmail, matchSlack, type SlackMessageEvent } from "./eventMatch.ts";
import { checkLoopGuard, hopsOf, parseHopMarker, RecentTriggers } from "./loopGuard.ts";
import type { RoutineTriggerContext } from "./triggerContext.ts";
import { loopGuardSkip, recordTriggerSkip } from "./triggerSkips.ts";

/** A message that arrived in a bot's own mailbox. */
export interface MailboxMessage extends MailEvent {
  readonly id: string;
  /** Sent from the bot's own address. */
  readonly fromSelf: boolean;
  /** Automated mail: Auto-Submitted, a list or a no-reply sender. */
  readonly fromBot: boolean;
}

export class RoutineEventRouter extends Context.Service<
  RoutineEventRouter,
  {
    readonly slackMessage: (botId: string, event: SlackMessageEvent) => Effect.Effect<void>;
    readonly mailReceived: (botId: string, mail: MailboxMessage) => Effect.Effect<void>;
  }
>()("t3/routineTriggers/RoutineEventRouter") {}

interface Candidate {
  readonly task: ScheduledTask;
  readonly allowBots: boolean;
}

export const layer = Layer.effect(
  RoutineEventRouter,
  Effect.gen(function* () {
    const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
    const sql = yield* SqlClient.SqlClient;
    const recent = new RecentTriggers();

    const route = Effect.fn("RoutineEventRouter.route")(function* (input: {
      readonly botId: string;
      readonly triggerType: string;
      readonly matches: (task: ScheduledTask) => Candidate | null;
      readonly author: { readonly authorIsSelf: boolean; readonly authorIsBot: boolean };
      readonly hops: number;
      readonly fingerprint: string;
      readonly eventId: string;
      readonly payload: unknown;
      readonly context: RoutineTriggerContext;
    }) {
      const { tasks } = yield* scheduled.list();
      const candidates = tasks.flatMap((task) => {
        if (!task.enabled || !isScheduledTaskEventSchedule(task.schedule)) return [];
        const candidate = input.matches(task);
        return candidate === null ? [] : [candidate];
      });
      for (const { task, allowBots } of candidates) {
        const now = yield* Clock.currentTimeMillis;
        const guard =
          checkLoopGuard({ ...input.author, hops: input.hops }, { allowBots }) ??
          (recent.admit(task.id, input.fingerprint, now) ? null : "repeat");
        if (guard !== null) {
          yield* recordTriggerSkip(
            loopGuardSkip(
              {
                taskId: task.id,
                botId: input.botId,
                triggerType: input.triggerType,
                at: DateTime.formatIso(DateTime.makeUnsafe(now)),
              },
              guard,
            ),
          ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          continue;
        }
        const result = yield* scheduled.triggerEvent({
          taskId: task.id,
          eventId: input.eventId,
          payload: input.payload,
          context: input.context,
        });
        if (result._tag === "skipped")
          yield* Effect.logInfo("routine event not run", {
            taskId: task.id,
            reason: result.reason,
          });
      }
    });

    const slackMessage = (botId: string, event: SlackMessageEvent) =>
      route({
        botId,
        triggerType: event.mentionsBot ? "slack_mention" : "slack_message",
        matches: (task) =>
          (task.schedule.type === "slack_message" || task.schedule.type === "slack_mention") &&
          task.schedule.botId === botId &&
          matchSlack(task.schedule, event)
            ? { task, allowBots: task.schedule.allowBots === true }
            : null,
        author: { authorIsSelf: event.fromSelf, authorIsBot: event.fromBot || event.fromSelf },
        hops: event.hops ?? hopsOf({ authorIsBot: event.fromBot || event.fromSelf }),
        fingerprint: `${event.channel}|${event.user ?? ""}|${event.text}`,
        eventId: `slack:${event.channel}:${event.ts}`,
        payload: {
          text: event.text,
          channel: event.channel,
          user: event.user ?? null,
          ts: event.ts,
          threadTs: event.threadTs ?? null,
        },
        context: {
          slack: { botId, channel: event.channel, threadTs: event.threadTs ?? event.ts },
          hops: event.hops ?? hopsOf({ authorIsBot: event.fromBot || event.fromSelf }),
        },
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("routing a Slack event to routines failed", { botId, cause }),
        ),
      );

    const mailReceived = (botId: string, mail: MailboxMessage) => {
      const marked = parseHopMarker(mail.snippet);
      const authorIsBot = mail.fromBot || mail.fromSelf || marked !== undefined;
      const hops = hopsOf({ authorIsBot, ...(marked === undefined ? {} : { marked }) });
      return route({
        botId,
        triggerType: "gmail_received",
        matches: (task) =>
          task.schedule.type === "gmail_received" &&
          task.schedule.botId === botId &&
          matchGmail(task.schedule, mail)
            ? { task, allowBots: task.schedule.allowBots === true }
            : null,
        author: { authorIsSelf: mail.fromSelf, authorIsBot },
        hops,
        fingerprint: `${mail.from}|${mail.subject}|${mail.snippet}`,
        eventId: `gmail:${mail.id}`,
        payload: { from: mail.from, subject: mail.subject, snippet: mail.snippet },
        context: { hops },
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("routing mail to routines failed", { botId, cause }),
        ),
      );
    };

    return RoutineEventRouter.of({ slackMessage, mailReceived });
  }),
);
