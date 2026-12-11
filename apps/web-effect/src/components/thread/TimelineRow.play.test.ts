import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { projectThreadSnapshot } from "../../domain/thread/timeline.ts";
import {
  attachmentMessage,
  filesWithWordsMessage,
  snapShotMessage,
  threadId,
} from "../../domain/thread/timeline.test-fixtures.ts";
import { I18n } from "../../i18n/I18n.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { ImageLightbox, ImageLightboxRelay } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { TimelineRow, TimelineRowProps } from "./TimelineRow.ts";

const Hosted = Html.component({
  name: "HostedTimelineRow",
  props: TimelineRowProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [TimelineRow(h, { props: h.props }), ImageLightboxRelay(h, {})],
        }),
    }),
});

// Asset URLs mint for thumbnails; the lightbox's own reads fail, so it draws no zoomable image.
const assets = Layer.effect(
  ThreadApi.ThreadApi,
  Effect.gen(function* () {
    const memory = yield* ThreadApi.ThreadApi;
    let minted = 0;
    return {
      ...memory,
      assetUrl: (resource) =>
        minted++ < 2 && resource._tag === "attachment"
          ? Effect.succeed(`/assets/${resource.attachmentId}`)
          : memory.assetUrl(resource),
    } satisfies ThreadApi.ThreadApi["Service"];
  }),
).pipe(Layer.provide(ThreadApiFixtures.makeMemory()));

const row = projectThreadSnapshot(attachmentMessage).rows.find(
  (candidate) => candidate._tag === "UserMessage",
)!;

// The message's chips draw in its markdown, which this host does not render; the
// story test drives their presses.
it.effect("opens a sent message's images in the lightbox", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Hosted, {
      row,
      threadId,
      theme: "dark",
      busy: false,
      findQuery: "",
      readOnly: false,
      guestShareId: null,
      timestampFormat: "locale",
      cwd: "/repo",
    });

    yield* play.click(HtmlLocator.role("button", { name: "Preview b.png" }));
    yield* play.expect(Locator.text("b.png (2/2)")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Previous media" }));
    yield* play.expect(Locator.text("a.png (1/2)")).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(Confirmations.layer, ImageLightbox.layer, assets),
      ),
    ),
  ),
);

it.effect("a sent Snap Shot shows its app and window, and its accessibility data", () =>
  Effect.gen(function* () {
    const capture = projectThreadSnapshot(snapShotMessage).rows.find(
      (candidate) => candidate._tag === "UserMessage",
    )!;
    const play = yield* HtmlPlay.make(Hosted, {
      row: capture,
      threadId,
      theme: "dark",
      busy: false,
      findQuery: "",
      readOnly: false,
      guestShareId: null,
      timestampFormat: "locale",
      cwd: "/repo",
    });

    yield* play.expect(Locator.text("Finder")).toExist();
    yield* play.expect(Locator.text("Downloads")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "View accessibility data" }));
    yield* play.expect(Locator.text("Downloads folder, 3 items")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Copy snapshot" })).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(Confirmations.layer, ImageLightbox.layer, assets),
      ),
    ),
  ),
);

it.effect("files sent with words sit above the bubble as cards, folded past four", () =>
  Effect.gen(function* () {
    const files = projectThreadSnapshot(filesWithWordsMessage).rows.find(
      (candidate) => candidate._tag === "UserMessage",
    )!;
    const play = yield* HtmlPlay.make(Hosted, {
      row: files,
      threadId,
      theme: "dark",
      busy: false,
      findQuery: "",
      readOnly: false,
      guestShareId: null,
      timestampFormat: "locale",
      cwd: "/repo",
    });

    yield* play.expect(HtmlLocator.role("button", { name: "Preview a.pdf" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Preview c.pdf" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Preview d.pdf" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Show 2 more" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Preview e.pdf" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Show less" })).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(Confirmations.layer, ImageLightbox.layer, assets),
      ),
    ),
  ),
);
