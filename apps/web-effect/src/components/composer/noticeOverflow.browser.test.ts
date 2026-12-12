import { BrowserHost, Html } from "effect/ui/html";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { messagesFor } from "../../i18n/messages.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { NoticeCard } from "./ComposerBanner.ts";

const NoticeProps = Schema.Struct({
  width: Schema.Number,
  title: Schema.String,
  description: Schema.String,
});

const Notice = Html.component({
  name: "ClippedNotice",
  props: NoticeProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div.attr("style", `width:${h.props.width}px`).children(
      NoticeCard(
        h,
        {
          id: "notice",
          variant: "warning",
          icon: h.span,
          title: h.props.title,
          // An empty description element: a notice whose detail renders no text.
          description: h.props.description === "" ? h.span : h.props.description,
        },
        messagesFor("en"),
      ),
    ),
});

const mountNotice = Effect.fnUntraced(function* (props: typeof NoticeProps.Type) {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(Notice, props, container));
  yield* Effect.promise(() =>
    expectElement.poll(() => container.querySelector("[data-slot=composer-banner]")).not.toBeNull(),
  );
});

const details = (name: string) => page.getByRole("button", { name });

it.live("a clipped notice title offers its details, as apps/web", () =>
  Effect.gen(function* () {
    const title = "The selected model is unavailable on this machine, so sends use a fallback";
    yield* mountNotice({ width: 220, title, description: "Sends wait" });
    yield* Effect.promise(() =>
      expectElement.element(details(`Show full title: ${title}`)).toBeVisible(),
    );
    yield* mountNotice({ width: 900, title: "Offline", description: "Sends wait" });
    yield* Effect.promise(() =>
      expectElement.element(details("Show full title: Offline")).not.toBeInTheDocument(),
    );
  }).pipe(Effect.scoped, Effect.provide(LayersFixtures.makeBrowser())),
);

it.live(
  "a narrow notice with an empty description offers no details for it, as apps/web (#52883)",
  () =>
    Effect.gen(function* () {
      // Under 400px the description is screen-reader only, which hides text only when it has some.
      yield* mountNotice({ width: 300, title: "Offline", description: "" });
      yield* mountNotice({ width: 300, title: "Busy", description: "Reconnecting in 5 seconds" });
      yield* Effect.promise(() =>
        expectElement.element(details("Show details: Busy")).toBeVisible(),
      );
      yield* Effect.promise(() =>
        expectElement.element(details("Show details: Offline")).not.toBeInTheDocument(),
      );
    }).pipe(Effect.scoped, Effect.provide(LayersFixtures.makeBrowser())),
);
