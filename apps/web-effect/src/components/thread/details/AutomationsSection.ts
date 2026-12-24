import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { reportedScheduledRunStatus } from "@t3tools/contracts/scheduledTask";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TimestampFormat } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { CalendarClock, Pencil, Play, Settings2 } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { AppRoute } from "../../../routes.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import * as SettingsDataApi from "../../../services/SettingsDataApi.ts";
import { LucideIcon, PlainButton, Switch } from "../../../ui/index.ts";
import { formatScheduledRelative } from "../../settings/DataFormat.ts";
import { scheduleLabel } from "../../settings/DataScheduledTasks.ts";
import {
  ICON_ACTION,
  ICON_CLASS,
  SECTION,
  SECTION_RULE,
  sectionHeading,
} from "../detailsStyles.ts";

// apps/web ThreadAutomationsPanel: the scheduled tasks bound to this thread. Loaded on its own
// chunk, since it reads the scheduled-task helpers Settings uses.

const STATUS_DOT: Record<ReturnType<typeof reportedScheduledRunStatus>, string> = {
  never: "bg-muted-foreground/40",
  running: "bg-sky-500",
  queued: "bg-amber-500",
  succeeded: "bg-emerald-500",
  failed: "bg-destructive",
};

const AutomationsMessage = UiSchema.TaggedEnum({
  ReceivedTasks: { tasks: SettingsDataApi.DataScheduledTasks, nowMs: Schema.Number },
  FailedTasks: { message: Schema.String },
  ReceivedTimestampFormat: { format: TimestampFormat },
  PressedManage: {},
  PressedRun: { id: ScheduledTaskId },
  ToggledEnabled: { id: ScheduledTaskId, enabled: Schema.Boolean },
  Settled: {},
  Failed: { message: Schema.String },
});
type AutomationsMessage = typeof AutomationsMessage.Type;

export const AutomationsSectionEvents = UiSchema.TaggedEnum({
  FailedAction: { message: Schema.String },
});

class UpdateTask extends Command.Service<UpdateTask>()("t3/thread/details/UpdateTask", {
  args: {
    task: SettingsDataApi.DataScheduledTask,
    change: Schema.Union([
      Schema.TaggedStruct("run", {}),
      Schema.TaggedStruct("enable", { enabled: Schema.Boolean }),
    ]),
  },
  success: AutomationsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const data = yield* SettingsDataApi.SettingsDataApi;
      return ({ task, change }) => {
        const ref = { environmentId: task.environmentId, taskId: task.id };
        return (
          change._tag === "run"
            ? data.runScheduledTaskNow(ref)
            : data.setScheduledTaskEnabled({ task: ref, enabled: change.enabled })
        ).pipe(
          Effect.match({
            onSuccess: () => AutomationsMessage.Settled(),
            onFailure: (error) =>
              AutomationsMessage.Failed({ message: SettingsDataApi.dataErrorText(error) }),
          }),
        );
      };
    }),
  );
}

export const AutomationsSection = Html.component({
  name: "ThreadDetailsAutomations",
  props: Schema.Struct({ threadId: ThreadId }),
  model: Schema.Struct({
    tasks: Schema.Array(SettingsDataApi.DataScheduledTask),
    timeZone: Schema.NullOr(Schema.String),
    nowMs: Schema.Number,
    error: Schema.NullOr(Schema.String),
    timestampFormat: TimestampFormat,
    busy: Schema.NullOr(ScheduledTaskId),
  }),
  message: AutomationsMessage,
  events: AutomationsSectionEvents,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      tasks: [],
      timeZone: null,
      nowMs: 0,
      error: null,
      timestampFormat: "locale",
      busy: null,
    }),
    update: {
      ReceivedTasks: ($, { tasks, nowMs }) =>
        $.evolve({
          tasks: tasks.tasks.filter((task) => task.threadId === $.props.threadId),
          timeZone: tasks.timeZone,
          nowMs,
          error: null,
        }),
      FailedTasks: ($, { message }) => $.evolve({ error: message }),
      ReceivedTimestampFormat: ($, { format }) => $.evolve({ timestampFormat: format }),
      PressedManage: ($) =>
        $.run(
          Router.push(
            AppRoute,
            AppRoute.SettingsSection({ params: { section: "scheduled-tasks" } }),
          ).pipe(Command.asNoop),
        ),
      PressedRun: ($, { id }) => {
        const task = $.model.tasks.find((entry) => entry.id === id);
        return task === undefined || $.model.busy !== null
          ? $
          : $.evolve({ busy: id }).run(UpdateTask.make({ task, change: { _tag: "run" } }));
      },
      ToggledEnabled: ($, { id, enabled }) => {
        const task = $.model.tasks.find((entry) => entry.id === id);
        return task === undefined || $.model.busy !== null
          ? $
          : $.evolve({ busy: id }).run(
              UpdateTask.make({ task, change: { _tag: "enable", enabled } }),
            );
      },
      Settled: ($) => $.evolve({ busy: null }),
      Failed: ($, { message }) =>
        $.evolve({ busy: null }).emit(AutomationsSectionEvents.FailedAction({ message })),
    },
    subscriptions: () => [
      Subscription.make(
        "automations-tasks",
        Stream.unwrap(
          Effect.map(SettingsDataApi.SettingsDataApi, (data) =>
            data.scheduledTasks.pipe(
              Stream.mapEffect((tasks) =>
                Effect.map(Clock.currentTimeMillis, (nowMs) =>
                  AutomationsMessage.ReceivedTasks({ tasks, nowMs }),
                ),
              ),
              Stream.catch((error) =>
                Stream.make(
                  AutomationsMessage.FailedTasks({ message: SettingsDataApi.dataErrorText(error) }),
                ),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "automations-timestamp-format",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.clientSettings.pipe(
              Stream.map((settings) => settings.timestampFormat),
              Stream.changes,
              Stream.map((format) => AutomationsMessage.ReceivedTimestampFormat({ format })),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      if (model.error === null && model.tasks.length === 0) return h.div.class("hidden");
      const m = messagesFor(h.reads.i18n.locale);
      const locale = h.reads.i18n.locale;
      const line = (task: SettingsDataApi.DataScheduledTask) => {
        const schedule = scheduleLabel(
          task.schedule,
          model.timestampFormat,
          model.timeZone,
          task.nextRunAt,
          m,
          locale,
        );
        const suffix =
          task.blockedByPolicy !== undefined
            ? task.blockedByPolicy
            : task.enabled && task.nextRunAt !== null
              ? m(msg`next ${{ time: formatScheduledRelative(task.nextRunAt, model.nowMs, m) }}`)
              : task.enabled
                ? null
                : m(msg({ context: "automation state" })`paused`);
        return suffix === null ? schedule : `${schedule} · ${suffix}`;
      };
      const manage = m(msg("Manage scheduled tasks"));
      return h.section
        .attr("aria-labelledby", "thread-details-automations-heading")
        .attr("data-thread-automations-panel", "")
        .class(SECTION, SECTION_RULE)
        .children(
          sectionHeading(h, "thread-details-automations-heading", m(msg("Automations")), [
            PlainButton(h, { onPress: AutomationsMessage.PressedManage() })
              .attr("aria-label", manage)
              .attr("title", manage)
              .class(ICON_ACTION)
              .children(LucideIcon(h, Settings2, { size: 14 }).attr("class", "size-3.5")),
          ]),
          h.ul.class("m-0 max-h-[13.5rem] list-none overflow-y-auto p-0").children(
            model.tasks.map((task) => {
              const schedule = line(task);
              const canRun = model.busy === null && task.lastRunStatus !== "running";
              return h.li
                .key(task.id)
                .class("group flex items-center gap-2.5 rounded-lg px-2.5 py-1.5")
                .children(
                  h.span
                    .class("relative inline-flex size-4 shrink-0 items-center justify-center")
                    .children(
                      LucideIcon(h, CalendarClock, { size: 16 }).attr("class", ICON_CLASS),
                      h.span
                        .attr("aria-hidden", "true")
                        .class(
                          "absolute -right-1 -top-1 size-1.5 rounded-full",
                          STATUS_DOT[reportedScheduledRunStatus(task)],
                        ),
                    ),
                  h.div
                    .class("min-w-0 flex-1")
                    .attr("title", `${task.title}\n${schedule}`)
                    .children(
                      h.span
                        .class("block truncate text-sm font-medium text-foreground/80")
                        .attr("dir", textDirection(task.title))
                        .children(task.title),
                      h.p.class("truncate text-2xs text-muted-foreground").children(schedule),
                    ),
                  PlainButton(h, { onPress: AutomationsMessage.PressedManage() })
                    .attr("aria-label", m(msg`Edit ${{ title: task.title }}`))
                    .attr("title", m(msg("Edit automation")))
                    .class(ICON_ACTION)
                    .children(LucideIcon(h, Pencil, { size: 14 }).attr("class", "size-3.5")),
                  // Webhook tasks need a request from their URL.
                  task.schedule.type !== "webhook" &&
                    PlainButton(h, { onPress: AutomationsMessage.PressedRun({ id: task.id }) })
                      .attr("aria-label", m(msg`Run ${{ title: task.title }} now`))
                      .attr("title", m(msg("Run now")))
                      .attr("disabled", canRun ? undefined : "")
                      .class(ICON_ACTION)
                      .children(LucideIcon(h, Play, { size: 14 }).attr("class", "size-3.5")),
                  Switch(h, {
                    checked: task.enabled,
                    size: "sm",
                    disabled: model.busy !== null,
                    label: task.enabled
                      ? m(msg`Pause ${{ title: task.title }}`)
                      : m(msg`Resume ${{ title: task.title }}`),
                    onCheckedChange: (enabled) =>
                      AutomationsMessage.ToggledEnabled({ id: task.id, enabled }),
                  }),
                );
            }),
          ),
          // Kept last, as apps/web's.
          model.error !== null &&
            h.p
              .class("px-2.5 py-1.5 text-2xs text-destructive")
              .children(m(msg`Could not load automations: ${{ error: model.error }}`)),
        );
    },
  })
  .pipe(Component.provide(UpdateTask.layer));
