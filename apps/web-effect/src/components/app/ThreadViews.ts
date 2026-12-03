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
 * The recent threads' views, bound and placed hidden so a thread switched away from keeps its
 * Model and its page; a hidden one is told it isn't `onScreen`. Placed under App's I18n and Toast
 * owners: a bound child resolves shared reads from its parent, not from where it shows.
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
  // Every kept view stays in the document, hidden unless shown, so switching back paints it as it
  // was: no row is rebuilt, measured or scrolled into place again. A stable order keeps a switch
  // from moving nodes, which would drop their scroll offsets and reload their frames.
  view: (h) =>
    h.div.class("contents").children(
      Object.keys(h.props.views)
        .sort()
        .map((key) =>
          h.div
            .key(key)
            .attr("data-thread-view", key)
            // `hidden` also takes it out of the accessibility tree and find-in-page.
            .attr("hidden", key === h.props.shown ? undefined : "")
            .class("contents")
            .children(h.children.threads(key)),
        ),
    ),
});
