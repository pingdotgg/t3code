import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectBrowser } from "vite-plus/test";

import { DismissOnOutsidePointer, TrackHighlightedDescription } from "./ComposerControls.ts";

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

let dismissals = 0;

const DrawerHost = Html.component({
  name: "DrawerDismissHost",
  model: Schema.Struct({}),
  message: HostMessage,
}).make({
  init: () => ({}),
  update: {
    Measured: ($) => $.model,
    Tracked: ($) => {
      dismissals++;
      return $.model;
    },
  },
  view: (h) =>
    h.div.children(
      h.button.attr("data-test-outside", "").children("Conversation"),
      h.div.attr("data-test-surface", "").children(
        h.div
          .attr("data-test-drawer", "")
          .onMount(DismissOnOutsidePointer({}).pipe(Mount.map(() => HostMessage.Tracked())))
          .children("Pull requests are not available for this project."),
        h.textarea.attr("aria-label", "Message"),
      ),
    ),
});

it.live(
  "a press outside the composer closes its command menu, one inside keeps it, as apps/web (#60534)",
  () =>
    Effect.gen(function* () {
      dismissals = 0;
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(DrawerHost, {}, container));
      yield* Effect.promise(() =>
        expectBrowser.poll(() => container.querySelector("[data-test-drawer]")).not.toBe(null),
      );
      const press = (selector: string) =>
        container
          .querySelector(selector)
          ?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      press("[data-test-drawer]");
      press("textarea");
      yield* Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      expectBrowser(dismissals).toBe(0);
      press("[data-test-outside]");
      yield* Effect.promise(() => expectBrowser.poll(() => dismissals, { timeout: 2_000 }).toBe(1));
    }),
);
