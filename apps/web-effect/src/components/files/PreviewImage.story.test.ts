import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import { DesktopCopyFile, DesktopWindow } from "../../lib/desktop.ts";
import { Toast } from "../../ui/index.ts";
import { ImageActionError, SaveImage } from "./imageActions.ts";
import { PreviewImageMessage, PreviewImageNoDeps } from "./PreviewImage.ts";

it.effect("the image's menu saves it under its file name and says why a save failed", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(PreviewImageNoDeps, {
      src: "https://env/files/logo.png?sig=1",
      name: "assets/logo.png",
      path: "/repo/assets/logo.png",
      workspaceRoot: "/repo",
    });
    s.shared(DesktopWindow, false)
      .shared(DesktopCopyFile, false)
      .send(PreviewImageMessage.OpenedImageMenu({ x: 10, y: 20 }))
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
