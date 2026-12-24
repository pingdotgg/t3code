import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

const WorkingTimerMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
});

/** Its own component, so the per-second tick repaints only this label, not the timeline. */
export const WorkingTimer = Html.component({
  name: "WorkingTimer",
  props: Schema.Struct({
    startedAt: Schema.String,
    /** apps/web WorkingTimelineRow reads "Compacting for …" while a compaction holds the turn. */
    activity: Schema.Literals(["working", "compacting"]),
  }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: WorkingTimerMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ now: null }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  subscriptions: ({ props }) => [
    props.startedAt.length > 0 &&
      Subscription.make("tick", props.startedAt, () =>
        // The first tick is immediate, so the label reads a time from the start.
        Stream.tick("1 second").pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((now) => WorkingTimerMessage.Ticked({ now })),
        ),
      ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const started = Date.parse(h.props.startedAt);
    const compacting = h.props.activity === "compacting";
    if (model.now === null || Number.isNaN(started)) {
      return h.span
        .class("tabular-nums")
        .children(compacting ? m(msg("Compacting…")) : m(msg("Working...")));
    }
    // apps/web formatWorkingTimerNow: whole seconds under a minute, then a duration.
    const seconds = Math.max(0, Math.floor((model.now - started) / 1000));
    const duration = seconds < 60 ? m(msg`${{ seconds }}s`) : formatDuration(seconds * 1_000, m);
    return h.span
      .class("tabular-nums")
      .children(
        compacting ? m(msg`Compacting for ${{ duration }}`) : m(msg`Working for ${{ duration }}`),
      );
  },
});
