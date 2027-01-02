import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts/orchestrationV2";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";

const AgentElapsedMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
});

/** apps/web AgentElapsed formatElapsedSeconds. */
function formatElapsedSeconds(totalSeconds: number, m: M): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) {
    return m(msg({ context: "elapsed time, seconds" })`${{ seconds }}s`);
  }
  const hours = Math.floor(minutes / 60);
  if (hours === 0) {
    return m(
      msg({
        context: "elapsed time, minutes and seconds",
      })`${{ minutes }}m ${{ seconds: String(seconds % 60).padStart(2, "0") }}s`,
    );
  }
  return m(
    msg({
      context: "elapsed time, hours and minutes",
    })`${{ hours }}h ${{ minutes: String(minutes % 60).padStart(2, "0") }}m`,
  );
}

/** apps/web AgentElapsed formatCompactElapsedSeconds: under ten hours, hours and minutes. */
export function formatCompactElapsedSeconds(totalSeconds: number, m: M): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return m(msg({ context: "elapsed time, seconds" })`${{ seconds }}s`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return m(msg({ context: "elapsed time, minutes" })`${{ minutes }}m`);
  if (minutes >= 600) {
    return m(msg({ context: "elapsed time, hours" })`${{ hours: Math.floor(minutes / 60) }}h`);
  }
  return formatElapsedSeconds(seconds, m);
}

/**
 * apps/web AgentElapsed: how long an agent has run, ticking while it works. Its own component,
 * so the tick repaints only this label.
 */
export const AgentElapsed = Html.component({
  name: "AgentElapsed",
  props: Schema.Struct({
    /** The machine whose host stamped the times, read on its clock; null reads this device's. */
    environmentId: Schema.NullOr(EnvironmentId),
    status: OrchestrationV2TurnItemStatus,
    startedAt: Schema.NullOr(Schema.String),
    completedAt: Schema.NullOr(Schema.String),
    /** apps/web's `compact`: one unit, as relationship rows show it. */
    compact: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({ now: Schema.Number }),
  message: AgentElapsedMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ now: 0 }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  subscriptions: ({ props }) => [
    isOrchestrationV2WorkActive(props.status) &&
      Subscription.make("tick", `${props.environmentId}:${props.startedAt ?? ""}`, () =>
        Stream.tick("1 second").pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((now) =>
            AgentElapsedMessage.Ticked({
              now: props.environmentId === null ? now : toServerClock(props.environmentId, now),
            }),
          ),
        ),
      ),
  ],
  view: (h, model) => {
    const elapsed = deriveSubagentElapsedMs(h.props, model.now);
    // A live agent reads nothing until its first tick, as apps/web's before its first frame.
    if (elapsed === null || (isOrchestrationV2WorkActive(h.props.status) && model.now === 0)) {
      return h.span.class("tabular-nums");
    }
    const { locale } = h.reads.i18n;
    return h.span
      .class("tabular-nums")
      .children(
        h.props.compact === true
          ? formatCompactElapsedSeconds(elapsed / 1000, messagesFor(locale))
          : formatElapsedSeconds(elapsed / 1000, messagesFor(locale)),
      );
  },
});
