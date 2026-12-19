import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import { Toast } from "../../ui/index.ts";
import { ImageActionError, SaveImage } from "./imageActions.ts";
import { PreviewImageMessage, PreviewImageNoDeps } from "./PreviewImage.ts";

it("zoom steps from the fitted scale and stops at 800 %", () => {
  const s = Story.start(PreviewImageNoDeps, { src: "/logo.png", name: "logo.png" });
  // A 1000×500 image in a 532×282 pane fits at half size, inside the pane's 32 px padding.
  s.send(PreviewImageMessage.MeasuredViewport({ size: { width: 532, height: 282 } }))
    .send(PreviewImageMessage.LoadedImage({ size: { width: 1000, height: 500 } }))
    .send(PreviewImageMessage.PressedZoomIn());
  assert.strictEqual(s.current.model.zoom, 0.625);
  s.send(PreviewImageMessage.PressedActualSize());
  for (let press = 0; press < 12; press += 1) s.send(PreviewImageMessage.PressedZoomIn());
  assert.strictEqual(s.current.model.zoom, 8);
  s.send(PreviewImageMessage.PressedFit());
  assert.strictEqual(s.current.model.zoom, null);
});

it("pinching out a huge image that fits below 5 % keeps it fitted, as apps/web", () => {
  const s = Story.start(PreviewImageNoDeps, { src: "/huge.png", name: "huge.png" });
  // A 40000×20000 image in a 532×282 pane fits at 1.25 %.
  s.send(PreviewImageMessage.MeasuredViewport({ size: { width: 532, height: 282 } }))
    .send(PreviewImageMessage.LoadedImage({ size: { width: 40000, height: 20000 } }))
    .send(PreviewImageMessage.PinchedImage({ factor: 0.9 }));
  assert.isNull(s.current.model.zoom);
  s.send(PreviewImageMessage.PinchedImage({ factor: 1.1 }));
  assert.strictEqual(s.current.model.zoom, 0.05);
});

it.effect("the image's menu saves it under its file name and says why a save failed", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PreviewImageNoDeps, {
      src: "https://env/files/logo.png?sig=1",
      name: "assets/logo.png",
      path: "/repo/assets/logo.png",
      workspaceRoot: "/repo",
    });
    s.send(PreviewImageMessage.OpenedImageMenu({ x: 10, y: 20 }))
      .send(PreviewImageMessage.PickedImageMenuItem({ value: "save" }))
      .sent(
        Toast.Owner,
        Toast.add({
          id: "preview-image-action",
          variant: "loading",
          title: "Preparing image download…",
        }),
      )
      .expectExact(SaveImage);
    assert.deepStrictEqual(s.pending[0]?.command.args, {
      src: "https://env/files/logo.png?sig=1",
      name: "logo.png",
    });
    assert.isNull(s.model.menu);
    s.fail(
      SaveImage,
      new ImageActionError({
        failure: {
          _tag: "Read",
          text: [msg`The file could not be fetched (HTTP ${{ status: 403 }}).`],
        },
      }),
    ).sent(
      Toast.Owner,
      Toast.update("preview-image-action", {
        variant: "error",
        title: "Could not save image",
        description: "The file could not be fetched (HTTP 403).",
      }),
    );
  }),
);
