import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Schema from "effect/Schema";

import { ThreadView, ThreadViewEvents, ThreadViewProps } from "../ThreadView.ts";

const ThreadViewsMessage = UiSchema.TaggedEnum({
  EmittedFromThread: { key: Schema.String, event: ThreadViewEvents },
});

export const ThreadViewsEvents = UiSchema.TaggedEnum({
  EmittedFromThread: { key: Schema.String, event: ThreadViewEvents },
});

/**
 * The recent threads' views, bound so a thread switched away from keeps its Model, Subscriptions
 * and running Commands, and only `shown` is placed. App's view places this under its I18n and
 * Toast owners: a bound child resolves shared reads from its parent, not from where it shows.
 */
export const ThreadViews = Html.component({
  name: "ThreadViews",
  props: Schema.Struct({
    /** Each kept thread's props, by `threadKey`. */
    views: Schema.Record(Schema.String, ThreadViewProps),
    shown: Schema.NullOr(Schema.String),
  }),
  model: Schema.Null,
  message: ThreadViewsMessage,
  events: ThreadViewsEvents,
  children: ($) => ({
    threads: Component.childMany(ThreadView, {
      keys: Object.keys($.props.views),
      props: (key) => ({ ...$.props.views[key]!, onScreen: key === $.props.shown }),
      onEmit: (event, key) => ThreadViewsMessage.EmittedFromThread({ key, event }),
    }),
  }),
}).make({
  init: () => null,
  update: ($, { key, event }) => $.emit(ThreadViewsEvents.EmittedFromThread({ key, event })),
  view: (h) =>
    h.div
      .class("contents")
      .children(h.props.shown === null ? null : h.children.threads(h.props.shown)),
});
