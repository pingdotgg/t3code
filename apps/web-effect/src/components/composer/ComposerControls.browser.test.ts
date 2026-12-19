import { Mount, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectBrowser } from "vite-plus/test";

import { TrackHighlightedDescription } from "./ComposerControls.ts";

const HostMessage = UiSchema.TaggedEnum({
  Measured: { truncated: Schema.Boolean },
  Tracked: {},
});

let truncated: boolean | null = null;

const Host = Html.component({
  name: "DescriptionMeasureHost",
  model: Schema.Struct({}),
  message: HostMessage,
}).make({
  init: () => ({}),
  update: {
    Measured: ($, message) => {
      truncated = message.truncated;
      return $.model;
    },
    Tracked: ($) => $.model,
  },
  view: (h) =>
    h.div
      .attr("data-test-lane", "")
      .style({ width: "600px" })
      .children(
        h.span
          .style({
            display: "block",
            overflow: "hidden",
            whiteSpace: "nowrap",
            textOverflow: "ellipsis",
          })
          .onMount(
            TrackHighlightedDescription({ hovered: true }).pipe(
              Mount.map((message) =>
                message._tag === "MeasuredDescription"
                  ? HostMessage.Measured({ truncated: message.truncated })
                  : HostMessage.Tracked(),
              ),
            ),
          )
          .children("Switch response model for this thread"),
      ),
});

it.live(
  "the command menu description re-measures when the composer resizes, as apps/web (#52824)",
  () =>
    Effect.gen(function* () {
      truncated = null;
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, {}, container));
      yield* Effect.promise(() => expectBrowser.poll(() => truncated).toBe(false));

      const lane = document.querySelector<HTMLElement>("[data-test-lane]");
      if (lane === null) throw new Error("no lane");
      lane.style.width = "40px";
      yield* Effect.promise(() => expectBrowser.poll(() => truncated).toBe(true));

      lane.style.width = "600px";
      yield* Effect.promise(() => expectBrowser.poll(() => truncated).toBe(false));
    }),
);
