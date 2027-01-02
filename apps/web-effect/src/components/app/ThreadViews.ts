import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { ThreadView, ThreadViewEvents, ThreadViewInEnv, ThreadViewProps } from "../ThreadView.ts";

const ThreadViewsMessage = UiSchema.TaggedEnum({
  EmittedFromThread: { key: Schema.String, event: ThreadViewEvents },
});

export const ThreadViewsEvents = UiSchema.TaggedEnum({
  EmittedFromThread: { key: Schema.String, event: ThreadViewEvents },
});

const isPrimaryThread = (
  primaryEnvironmentId: EnvironmentId | undefined,
  view: ThreadViewProps | undefined,
) => primaryEnvironmentId !== undefined && view?.environmentId === primaryEnvironmentId;

const viewProps = (
  props: {
    readonly views: Record<string, ThreadViewProps>;
    readonly shown: string | null;
    readonly overlaid?: boolean | undefined;
  },
  key: string,
): ThreadViewProps => ({
  ...props.views[key]!,
  onScreen: key === props.shown,
  ...(props.overlaid === true && key === props.shown ? { overlaid: true } : {}),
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
    /** Settings or Usage is open over the shown thread. */
    overlaid: Schema.optional(Schema.Boolean),
    /** Threads on the primary environment reuse App's root Env so child layers stay cached. */
    primaryEnvironmentId: Schema.optional(EnvironmentId),
  }),
  model: Schema.Null,
  message: ThreadViewsMessage,
  events: ThreadViewsEvents,
  children: ($) => {
    const keys = Object.keys($.props.views);
    const primaryKeys: Array<string> = [];
    const remoteKeys: Array<string> = [];
    for (const key of keys) {
      if (isPrimaryThread($.props.primaryEnvironmentId, $.props.views[key])) primaryKeys.push(key);
      else remoteKeys.push(key);
    }
    return {
      primary: Component.childMany(ThreadViewInEnv, {
        keys: primaryKeys,
        props: (key) => viewProps($.props, key),
        onEmit: (event, key) => ThreadViewsMessage.EmittedFromThread({ key, event }),
      }),
      remote: Component.childMany(ThreadView, {
        keys: remoteKeys,
        props: (key) => viewProps($.props, key),
        onEmit: (event, key) => ThreadViewsMessage.EmittedFromThread({ key, event }),
      }),
    };
  },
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
            .attr("data-kept-thread", key)
            // `hidden` also takes it out of the accessibility tree and find-in-page.
            .attr("hidden", key === h.props.shown ? undefined : "")
            .class("contents")
            .children(
              isPrimaryThread(h.props.primaryEnvironmentId, h.props.views[key])
                ? h.children.primary(key)
                : h.children.remote(key),
            ),
        ),
    ),
});
