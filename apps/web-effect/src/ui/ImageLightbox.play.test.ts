import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { I18n } from "../i18n/I18n.ts";
import { makePlayApp } from "../../testkit/PlayApp.ts";
import { Button } from "./Button.ts";
import { ImageLightbox, ImageLightboxRelay, ShowLightbox } from "./ImageLightbox.ts";

const Msg = UiSchema.TaggedEnum({
  PressedPreview: {},
  PressedEditablePreview: {},
  PressedDrawablePreview: {},
});

// The gallery's media avoid the zoomable image, whose mount draws with the real DOM.
const Preview = Html.component({ name: "Preview", model: Schema.Null, message: Msg })
  .make({
    init: () => null,
    update: {
      PressedPreview: ($) =>
        $.run(
          ShowLightbox.make({
            items: [
              { src: null, name: "missing.png", kind: "image", remote: false },
              { src: "/clip.mp4", name: "clip.mp4", kind: "video", remote: false },
            ],
            index: 0,
          }),
        ),
      PressedEditablePreview: ($) =>
        $.run(
          ShowLightbox.make({
            items: [
              {
                src: null,
                name: "shot.png",
                kind: "image",
                remote: false,
                edit: { key: "draft-image-1", mimeType: "image/png" },
              },
            ],
            index: 0,
          }),
        ),
      PressedDrawablePreview: ($) =>
        $.run(
          ShowLightbox.make({
            items: [
              {
                src: "/one.png",
                name: "one.png",
                kind: "image",
                remote: false,
                edit: { key: "draft-image-1", mimeType: "image/png" },
              },
              { src: "/two.png", name: "two.png", kind: "image", remote: false },
            ],
            index: 0,
          }),
        ),
    },
    view: (h) =>
      I18n(h, {
        props: {},
        view: () =>
          h.div(
            Button(h, { onPress: Msg.PressedPreview() }).children("Preview"),
            Button(h, { onPress: Msg.PressedEditablePreview() }).children("Editable preview"),
            Button(h, { onPress: Msg.PressedDrawablePreview() }).children("Drawable preview"),
            ImageLightboxRelay(h, {}),
          ),
      }),
  })
  .pipe(Component.provide(ShowLightbox.layer.pipe(Layer.provideMerge(ImageLightbox.layer))));

// The relay reads host file access and mints asset URLs through the app's services.
const testLayer = Layer.merge(makePlayApp({ url: "/" }), TestGlobalEvents.layer);

it.effect("disables Draw on image when an editable image fails to load, as apps/web (#53795)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Preview, {});
    yield* play.click(HtmlLocator.role("button", { name: "Editable preview" }));
    yield* play
      .expect(
        Locator.text("Image unavailable. The file may have been moved or deleted.", {
          exact: false,
        }),
      )
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Draw on image" })).toBeDisabled();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "puts the image's name, Draw on image and Close in one row above it, as apps/web (#54707)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Preview, {});
      yield* play.click(HtmlLocator.role("button", { name: "Editable preview" }));
      const header = Locator.attr("data-lightbox-header", "");
      yield* play
        .expect(Locator.inside(header, Locator.text("shot.png", { exact: false })))
        .toExist();
      yield* play
        .expect(Locator.inside(header, HtmlLocator.role("button", { name: "Draw on image" })))
        .toExist();
      yield* play
        .expect(Locator.inside(header, HtmlLocator.role("button", { name: "Close image preview" })))
        .toExist();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("arrow keys pick drawing colors without switching images, as apps/web (#70184)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Preview, {});
    yield* play.click(HtmlLocator.role("button", { name: "Drawable preview" }));
    yield* play.click(HtmlLocator.role("button", { name: "Draw on image" }));
    const theme = HtmlLocator.role("radio", { name: "Theme color" });
    const red = HtmlLocator.role("radio", { name: "Red" });
    yield* play.expect(theme).toBeChecked();
    yield* play.keydown(theme, "ArrowRight");
    yield* play.expect(red).toBeChecked();
    yield* play.expect(red).toBeFocused();
    yield* play.keydown(red, "ArrowLeft");
    yield* play.keydown(theme, "ArrowLeft");
    yield* play.expect(HtmlLocator.role("radio", { name: "Black" })).toBeChecked();
    yield* play.expect(Locator.text("one.png (1/2)", { exact: false })).toExist();
  }).pipe(Effect.provide(testLayer)),
);
