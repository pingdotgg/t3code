import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

const TENTHS_FOR_MS = 10_000;

const LiveDurationMessage = UiSchema.TaggedEnum({ Ticked: { now: Schema.Number } });

/**
 * apps/web's tickLiveDuration: time since `sinceMs`, in tenths of a second for the first ten
 * seconds and then by the second. Its own component, so only it repaints on the tick.
 */
export const LiveDuration = Html.component({
  name: "LiveDuration",
  props: Schema.Struct({
    /** The machine whose host stamped `sinceMs`; null reads this device's clock. */
    environmentId: Schema.NullOr(EnvironmentId),
    sinceMs: Schema.Number,
  }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: LiveDurationMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ now: null }),
  update: { Ticked: ($, { now }) => $.evolve({ now }) },
  subscriptions: ({ props }) => {
    const switchAt = props.sinceMs + TENTHS_FOR_MS;
    const ticks = (interval: "100 millis" | "1 second") =>
      Stream.tick(interval).pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) =>
          props.environmentId === null ? now : toServerClock(props.environmentId, now),
        ),
      );
    return [
      Subscription.make("tick", `${props.environmentId}:${props.sinceMs}`, () =>
        // The first tick is immediate, so the label reads a time from the start.
        ticks("100 millis").pipe(
          Stream.takeUntil((now) => now >= switchAt),
          Stream.concat(ticks("1 second").pipe(Stream.drop(1))),
          Stream.map((now) => LiveDurationMessage.Ticked({ now })),
        ),
      ),
    ];
  },
  view: (h, model) =>
    h.span
      .class("tabular-nums")
      .children(
        model.now === null
          ? ""
          : formatLiveDuration(
              model.now - h.props.sinceMs,
              messagesFor(h.reads.i18n.locale),
              h.reads.i18n.locale,
            ),
      ),
});
