import { Command, Component, Router, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  isBackgroundWorkStopPending,
  presentPendingBackgroundWork,
} from "@t3tools/client-runtime/state/thread-execution";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import { CircleAlert, CircleDashed, RefreshCw, Terminal } from "lucide";

import { labelIsCommand, type BackgroundWork } from "../../domain/thread/backgroundWork.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveBackgroundWork } from "../../queries/LiveBackgroundWork.ts";
import { LiveThreadSyncPhase } from "../../queries/LiveThreadSyncPhase.ts";
import { AppRoute } from "../../routes.ts";
import { threadApiErrorText, ThreadApi } from "../../services/ThreadApi.ts";
import { Button, Dialog, InlineButton } from "../../ui/index.ts";
import { LucideIcon } from "../../ui/Lucide.ts";

// apps/web ThreadNow: lines of thread state at the end of the timeline. Ported: the background
// work line (ThreadActivityBanners backgroundWorkNowItem + BackgroundWorkDetails) and the sync
// label (ThreadSyncStatus).

/** apps/web ThreadNow lineClassName, so every line at the end of the timeline reads as one family. */
const LINE_CLASS =
  "mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 pointer-coarse:[&_[data-slot=inline-button]]:relative pointer-coarse:[&_[data-slot=inline-button]]:after:absolute pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-x-1.5 pointer-coarse:[&_[data-slot=inline-button]]:after:-inset-y-3.5 transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none";

const ElapsedMessage = UiSchema.TaggedEnum({ Ticked: { now: Schema.Number } });

/** How long the one task has run; its own component, so the tick repaints only this label. */
const BackgroundWorkElapsed = Html.component({
  name: "BackgroundWorkElapsed",
  props: Schema.Struct({ startedAtMs: Schema.Number }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: ElapsedMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ now: null }),
  update: { Ticked: ($, { now }) => $.evolve({ now }) },
  subscriptions: ({ props }) => [
    Subscription.make("tick", String(props.startedAtMs), () =>
      // The first tick is immediate, so the label reads a time from the start.
      Stream.tick("1 second").pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) => ElapsedMessage.Ticked({ now })),
      ),
    ),
  ],
  view: (h, model) =>
    h.span
      .class("tabular-nums")
      .children(
        model.now === null
          ? ""
          : formatDuration(
              Math.max(1_000, model.now - h.props.startedAtMs),
              messagesFor(h.reads.i18n.locale),
            ),
      ),
});

export const BackgroundWorkLineMessage = UiSchema.TaggedEnum({
  PressedStop: {},
  AcceptedStop: {},
  FailedStop: { message: Schema.String },
  ElapsedStopRetry: {},
  PressedDetails: {},
  ClosedDetails: {},
  PressedOpenSubagent: { threadId: ThreadId },
  PressedOpenRemoteSubagent: { environmentId: EnvironmentId, threadId: ThreadId },
});
type BackgroundWorkLineMessage = typeof BackgroundWorkLineMessage.Type;

export const BackgroundWorkLineEvents = UiSchema.TaggedEnum({
  RequestedOpenThread: { threadId: ThreadId },
  FailedStop: { message: Schema.String },
});

const BackgroundWorkLineProps = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** A live run's Stop is the composer's; without operate access nothing stops. */
  stopDisabled: Schema.Boolean,
});

/** apps/web's Stop on the work line: interrupts the thread, which ends its background work. */
export class StopBackgroundWork extends Command.Service<StopBackgroundWork>()(
  "t3/thread/StopBackgroundWork",
  { args: { threadId: ThreadId }, success: BackgroundWorkLineMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi;
      return ({ threadId }) =>
        api.stopBackgroundWork(threadId).pipe(
          Effect.match({
            onSuccess: () => BackgroundWorkLineMessage.AcceptedStop(),
            onFailure: (error) =>
              BackgroundWorkLineMessage.FailedStop({ message: threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

const StopRequest = Schema.Struct({
  taskIds: Schema.Array(Schema.String),
  /** The server took the Stop; the tasks stay listed until they end, or the retry window passes. */
  accepted: Schema.Boolean,
});

const workOf = (result: AsyncResult.AsyncResult<BackgroundWork, unknown>): BackgroundWork =>
  Option.getOrElse(AsyncResult.value(result), (): BackgroundWork => []);

/** As apps/web: an accepted Stop stays pending while the tasks it named are listed. */
function stopping(stop: typeof StopRequest.Type | null, work: BackgroundWork): boolean {
  return isBackgroundWorkStopPending(
    stop === null
      ? null
      : { threadKey: "", taskIds: stop.taskIds, retryAt: stop.accepted ? 0 : null },
    "",
    work.map((entry) => entry.task),
    false,
  );
}

type LineH = Html.H<BackgroundWorkLineMessage>;
type Entry = BackgroundWork[number];

function kindLabel(kind: string, m: M): string {
  switch (kind) {
    case "subagent":
      return m(msg({ context: "kind of background work" })`subagent`);
    case "command":
      return m(msg({ context: "kind of background work" })`command`);
    case "monitor":
      return m(msg({ context: "kind of background work" })`monitor`);
    case "background_task":
      return m(msg({ context: "kind of background work" })`background task`);
    default:
      return kind.replaceAll("_", " ");
  }
}

/** A task's label, in monospace when it is the command its item ran (apps/web). */
function label(h: LineH, entry: Entry, text: string) {
  return labelIsCommand(entry.line, text) ? h.span.class("font-mono").children(text) : text;
}

/** apps/web BackgroundWorkDetails: one section per task, with its command and subagent link. */
function details(h: LineH, m: M, work: BackgroundWork) {
  return Dialog.Root(h, {
    key: "background-work-details",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => BackgroundWorkLineMessage.ClosedDetails() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          Dialog.Header(h).children(Dialog.Title(h, dialog).children(m(msg("Background work")))),
          Dialog.Panel(h).children(
            h.div.class("space-y-5").children(
              work.map(({ task, detail }) => {
                const command = task.command ?? detail?.command ?? undefined;
                const description = task.description?.trim();
                const title =
                  description && description !== command?.trim()
                    ? description
                    : command
                      ? m(msg({ context: "title of a background shell command" })`Command`)
                      : kindLabel(task.kind, m);
                const childThreadId = task.kind === "subagent" ? task.childThreadId : undefined;
                const remoteChild = task.kind === "subagent" ? (detail?.remoteChild ?? null) : null;
                return h.section
                  .key(task.taskId)
                  .class("space-y-2 text-sm")
                  .children(
                    h.div
                      .class("flex items-baseline justify-between gap-3")
                      .children(
                        h.h3.class("font-medium").children(title),
                        h.span
                          .class("shrink-0 text-xs text-muted-foreground")
                          .children(
                            backgroundWorkHoldsCompletion([task])
                              ? m(msg({ context: "status of background work" })`Waiting`)
                              : m(msg({ context: "status of background work" })`Running`),
                          ),
                      ),
                    command &&
                      h.div
                        .class(
                          "rounded-md border border-border bg-muted/20 p-3 font-mono text-xs whitespace-pre-wrap break-words",
                        )
                        .children(command),
                    childThreadId !== undefined
                      ? Button(h, {
                          size: "sm",
                          variant: "outline",
                          onPress: BackgroundWorkLineMessage.PressedOpenSubagent({
                            threadId: childThreadId,
                          }),
                        }).children(m(msg("Open subagent")))
                      : remoteChild !== null &&
                          Button(h, {
                            size: "sm",
                            variant: "outline",
                            onPress:
                              BackgroundWorkLineMessage.PressedOpenRemoteSubagent(remoteChild),
                          }).children(m(msg("Open subagent"))),
                  );
              }),
            ),
          ),
        ],
      }),
  });
}

/**
 * apps/web backgroundWorkNowItem: "Running · <command>" or a count of subagents and commands
 * still at work after their run ended, with the one task's elapsed time, Details and Stop.
 */
export const BackgroundWorkLine = Html.component({
  name: "BackgroundWorkLine",
  props: BackgroundWorkLineProps,
  model: Schema.Struct({
    stop: Schema.NullOr(StopRequest),
    detailsOpen: Schema.Boolean,
  }),
  message: BackgroundWorkLineMessage,
  events: BackgroundWorkLineEvents,
  reads: { i18n: I18n },
  queries: {
    work: {
      query: LiveBackgroundWork,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
  },
  restore: (model) => ({ ...model, detailsOpen: false }),
})
  .make({
    init: () => ({ stop: null, detailsOpen: false }),
    update: {
      PressedStop: ($) => {
        const work = workOf($.queries.work);
        if ($.props.stopDisabled || work.length === 0 || stopping($.model.stop, work)) return $;
        return $.evolve({
          stop: { taskIds: work.map((entry) => entry.task.taskId), accepted: false },
        }).run(StopBackgroundWork.make({ threadId: $.props.threadId }));
      },
      AcceptedStop: ($) =>
        $.model.stop === null ? $ : $.evolve({ stop: { ...$.model.stop, accepted: true } }),
      FailedStop: ($, { message }) =>
        $.evolve({ stop: null }).emit(BackgroundWorkLineEvents.FailedStop({ message })),
      ElapsedStopRetry: ($) => $.evolve({ stop: null }),
      PressedDetails: ($) => $.evolve({ detailsOpen: true }),
      ClosedDetails: ($) => $.evolve({ detailsOpen: false }),
      PressedOpenSubagent: ($, { threadId }) =>
        $.evolve({ detailsOpen: false }).emit(
          BackgroundWorkLineEvents.RequestedOpenThread({ threadId }),
        ),
      // App opens it in place when this client reaches that machine, else read-only over the link.
      PressedOpenRemoteSubagent: ($, { environmentId, threadId }) =>
        $.evolve({ detailsOpen: false }).run(
          Router.push(
            AppRoute,
            AppRoute.LinkedThread({
              params: {
                viaEnvironmentId: $.props.environmentId,
                linkedEnvironmentId: environmentId,
                linkedThreadId: threadId,
              },
            }),
          ).pipe(Command.asNoop),
        ),
    },
    subscriptions: ({ model }) => [
      // apps/web: a Stop the server took may be pressed again once the adapter's own timeout ends.
      model.stop?.accepted === true &&
        Subscription.make("stop-retry", model.stop.taskIds.join("\n"), () =>
          Stream.fromEffect(Effect.sleep(BACKGROUND_WORK_STOP_RETRY_AFTER_MS)).pipe(
            Stream.map(() => BackgroundWorkLineMessage.ElapsedStopRetry()),
          ),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const work = workOf(h.queries.work);
      const presentation = presentPendingBackgroundWork(
        work.map((entry) => entry.task),
        m,
      );
      if (presentation === null) return h.div.class("contents");
      const rows = presentation.items.map((item) => ({
        item,
        entry: work.find((entry) => entry.task.taskId === item.taskId)!,
      }));
      const [only] = rows.length === 1 ? rows : [];
      const newest = rows
        .filter((row) => row.entry.line?.activity)
        .toSorted(
          (left, right) =>
            (right.entry.line?.updatedAtMs ?? 0) - (left.entry.line?.updatedAtMs ?? 0),
        )[0];
      const startedAtMs = only?.entry.line?.startedAtMs ?? null;
      const isStopping = stopping(model.stop, work);
      // apps/web styles a lone command label inside its title; the title splits around it.
      const styledOnly =
        only !== undefined &&
        only.item.label !== only.item.kind &&
        (labelIsCommand(only.entry.line, only.item.label) || only.item.label.includes("\n"));
      const title = styledOnly
        ? (presentation.waiting
            ? m(msg`Waiting · ${{ label: "\u0000" }}`)
            : m(msg`Running · ${{ label: "\u0000" }}`)
          )
            .split("\u0000")
            .flatMap((part, index) =>
              index === 0 ? [part] : [label(h, only.entry, only.item.label), part],
            )
        : presentation.title;
      const description = only
        ? (only.entry.line?.activity ?? null)
        : newest
          ? labelIsCommand(newest.entry.line, newest.item.label)
            ? [label(h, newest.entry, newest.item.label), `: ${newest.entry.line?.activity ?? ""}`]
            : `${newest.item.label}: ${newest.entry.line?.activity ?? ""}`
          : rows.flatMap((row, index) => [
              index > 0 ? ", " : "",
              label(h, row.entry, row.item.label),
            ]);
      return h.div
        .attr("data-thread-now-line", "true")
        .attr("data-background-work", "")
        .class(LINE_CLASS, "items-baseline")
        .children(
          h.span
            .attr("aria-hidden", "true")
            .class("flex size-3.5 shrink-0 self-center items-center justify-center")
            .children(
              LucideIcon(
                h,
                rows.every((row) => row.item.kind !== "subagent") ? Terminal : CircleDashed,
              ),
            ),
          h.span
            .class("min-w-0 truncate")
            .children(
              title,
              description !== null &&
                (typeof description !== "object" || description.length > 0) && [
                  " ",
                  h.span
                    .class("ms-0.5 text-muted-foreground/60 light:text-muted-foreground/80")
                    .children(description),
                ],
            ),
          h.span.class("ms-1.5 flex shrink-0 items-baseline gap-2.5").children(
            startedAtMs !== null &&
              BackgroundWorkElapsed(h, { key: String(startedAtMs), props: { startedAtMs } }),
            InlineButton(h, { onPress: BackgroundWorkLineMessage.PressedDetails() }).children(
              m(msg("Details")),
            ),
            InlineButton(h, {
              disabled: h.props.stopDisabled || isStopping,
              onPress: BackgroundWorkLineMessage.PressedStop(),
            }).children(
              isStopping
                ? m(msg("Stopping..."))
                : m(msg({ context: "verb, stops background work" })`Stop`),
            ),
          ),
          model.detailsOpen && details(h, m, work),
        );
    },
  })
  .pipe(Component.provide([LiveBackgroundWork.layer, StopBackgroundWork.layer]));

/** apps/web threadSyncLabel. */
function syncLabel(phase: "loading" | "syncing" | "failed", m: M): string {
  switch (phase) {
    case "loading":
      return m(msg("Loading messages..."));
    case "syncing":
      return m(msg("Syncing messages..."));
    case "failed":
      return m(msg("Could not sync messages"));
  }
}

/**
 * apps/web ThreadSyncStatus: "Loading messages..." and the like, drawn by its owner in space the
 * timeline already leaves, so it never shifts the rows.
 */
export const ThreadSyncStatus = Html.component({
  name: "ThreadSyncStatus",
  props: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { i18n: I18n },
  queries: {
    phase: {
      query: LiveThreadSyncPhase,
      args: ({ props }) => ({ environmentId: props.environmentId, threadId: props.threadId }),
      restore: false,
    },
  },
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) => {
      const phase = Option.getOrNull(AsyncResult.value(h.queries.phase));
      if (phase === null) return h.div.class("contents");
      const m = messagesFor(h.reads.i18n.locale);
      return h.div
        .attr("role", phase === "failed" ? "alert" : "status")
        .attr("data-composer-sync-status", phase)
        .class(LINE_CLASS, "pb-0")
        .children(
          LucideIcon(h, phase === "failed" ? CircleAlert : RefreshCw).attr("aria-hidden", "true"),
          h.span.class("truncate").children(syncLabel(phase, m)),
        );
    },
  })
  .pipe(Component.provide(LiveThreadSyncPhase.layer));
