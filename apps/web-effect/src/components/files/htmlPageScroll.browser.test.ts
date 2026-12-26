import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { it } from "@effect/vitest";
import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  isFilePreviewScrollRestored,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { HtmlPage } from "./richPreview.ts";

const page = (selfScroll: boolean) =>
  `data:text/html,${encodeURIComponent(
    `<body style="height:4000px">${selfScroll ? "<script>addEventListener('load',()=>scrollTo(0,600))</script>" : ""}${FILE_PREVIEW_SCROLL_SCRIPT}</body>`,
  )}`;

const Host = Html.component({
  name: "HtmlPageScrollHost",
  props: Schema.Struct({ url: Schema.String }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.div
      .style({ height: "200px", display: "flex" })
      .children(HtmlPage(h, "page.html", h.props.url, "env:thread:/repo:page.html")),
});

const nextMessage = (matches: (data: unknown) => boolean) =>
  Effect.callback<void>((resume) => {
    const listener = (event: MessageEvent) => {
      if (matches(event.data)) resume(Effect.void);
    };
    window.addEventListener("message", listener);
    return Effect.sync(() => window.removeEventListener("message", listener));
  });

const mounted = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (element) => Effect.sync(() => element.remove()),
  ).pipe(Effect.tap((container) => Layer.build(BrowserHost.mount(Host, { url }, container))));

it.live(
  "an HTML preview opened again scrolls back to where it was read, as apps/web (#56230)",
  () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const reported = yield* Effect.forkChild(
            nextMessage((data) => (readFilePreviewScroll(data)?.y ?? 0) > 0),
          );
          yield* mounted(page(true));
          yield* Fiber.join(reported);
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const restored = yield* Effect.forkChild(nextMessage(isFilePreviewScrollRestored));
          yield* mounted(page(false));
          yield* Fiber.join(restored);
        }),
      );
    }).pipe(Effect.timeout("10 seconds")),
);
