import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  drawingKeyOf,
  ImageLightboxMessage as Msg,
  ImageLightboxRelay,
  SaveDrawing,
} from "./ImageLightbox.ts";

const gallery = {
  items: [
    {
      src: "blob:shot",
      name: "shot.png",
      kind: "image" as const,
      remote: false,
      edit: { key: "draft-image-1", mimeType: "image/png" },
    },
    { src: "blob:other", name: "other.png", kind: "image" as const, remote: false },
  ],
  index: 0,
};
const line = { kind: "arrow" as const, color: "#ef4444", width: 4, path: "M 0 0 L 9 9" };

type Steps = Effect.Success<ReturnType<typeof drawing>>;
// Focus moves are not what these cover.
const settle = (s: Steps) => {
  while (s.pending.some((pending) => pending.command.name === HtmlCommand.Focus.name)) {
    s.resolve(HtmlCommand.Focus, { found: true });
  }
};

const drawing = () =>
  Effect.gen(function* () {
    // Draft images are no host media, so their file access is never read.
    const s = (yield* Story.make(ImageLightboxRelay, {})).keepPending("hostGrants");
    s.send(Msg.ReceivedGallery({ gallery })).send(Msg.PressedDrawOnImage());
    settle(s);
    s.send(Msg.MeasuredDrawing({ size: { width: 100, height: 50 } }));
    return s;
  });

describe("ImageLightbox drawing", () => {
  it.effect("saves the marks as the image's new file and shows it in place", () =>
    Effect.gen(function* () {
      const s = yield* drawing();
      s.send(Msg.DrewLine({ line }));
      s.send(Msg.PressedDone());
      settle(s);
      const save = s.pending.find(
        (pending) => pending.command.name === "ui/ImageLightboxSaveDrawing",
      );
      assert.deepInclude(save?.command.args, {
        index: 0,
        key: "draft-image-1",
        src: "blob:shot",
        mimeType: "image/png",
      });
      s.resolve(
        SaveDrawing,
        Msg.SavedDrawing({ index: 0, src: "blob:edited", name: "shot.png", mimeType: "image/png" }),
      );
      settle(s);
      assert.isNull(s.model.drawing);
      assert.deepStrictEqual(s.model.edited["0"], {
        src: "blob:edited",
        name: "shot.png",
        mimeType: "image/png",
      });
    }),
  );

  it.effect("marks hold the image: the gallery doesn't turn, and Escape drops them", () =>
    Effect.gen(function* () {
      const s = yield* drawing();
      s.send(Msg.DrewLine({ line })).send(Msg.PressedNextMedia());
      assert.strictEqual(s.model.gallery.index, 0);
      s.send(Msg.RequestedCloseLightbox({ escape: false, closeButton: false }));
      assert.isTrue(s.model.open);
      s.send(Msg.RequestedCloseLightbox({ escape: true, closeButton: false }));
      settle(s);
      assert.isNull(s.model.drawing);
      assert.isTrue(s.model.open);
    }),
  );

  it.effect("the shown image failing to load ends the drawing, as apps/web (#53795)", () =>
    Effect.gen(function* () {
      const s = yield* drawing();
      s.send(Msg.FailedMedia({ index: 1 }));
      assert.isNotNull(s.model.drawing);
      s.send(Msg.FailedMedia({ index: 0 }));
      assert.isNull(s.model.drawing);
    }),
  );

  it.effect("picking a color swatch recolors the active text label", () =>
    Effect.gen(function* () {
      const s = yield* drawing();
      s.send(Msg.PressedTextAt({ point: { x: 10, y: 10 }, scale: 1, color: "#2563eb" }));
      settle(s);
      const mark = {
        kind: "text" as const,
        id: 1,
        x: 10,
        y: 20,
        color: "#2563eb",
        outline: "rgba(255,255,255,0.85)",
        size: 24,
        text: "Hi",
        bounds: { x: 8, y: 2, width: 30, height: 20 },
      };
      s.send(Msg.PlacedLabel({ input: "", mark }));
      s.send(Msg.PickedColor({ color: "#000000" }));
      s.send(Msg.RecoloredDrawing({ swatch: "#000000", color: "#000000" }));
      assert.deepInclude(s.model.drawing?.label, {
        color: "#000000",
        outline: "rgba(255,255,255,0.85)",
      });
      assert.deepInclude(s.model.drawing?.label?.mark, { color: "#000000" });
      s.send(Msg.RecoloredDrawing({ swatch: "#ef4444", color: "#ef4444" }));
      assert.deepInclude(s.model.drawing?.label?.mark, {
        color: "#ef4444",
        outline: "rgba(0,0,0,0.6)",
      });
    }),
  );

  it.effect("undo takes back the last mark", () =>
    Effect.gen(function* () {
      const s = yield* drawing();
      s.send(Msg.DrewLine({ line })).send(Msg.DrewLine({ line })).send(Msg.PressedUndo());
      assert.strictEqual(s.model.drawing?.marks.length, 1);
      settle(s);
    }),
  );
});

describe("ImageLightbox drawing keys", () => {
  const press = (
    key: string,
    mods: { shift?: boolean; ctrl?: boolean; alt?: boolean; meta?: boolean } = {},
    code = "",
  ) =>
    drawingKeyOf({
      key,
      code,
      shift: mods.shift ?? false,
      ctrl: mods.ctrl ?? false,
      alt: mods.alt ?? false,
      meta: mods.meta ?? false,
      composing: false,
      repeat: false,
      altGraph: false,
      editable: false,
      selectionStart: null,
      selectionEnd: null,
    });

  it("ignore extra modifiers and work with CapsLock, as apps/web", () => {
    assert.deepStrictEqual(press("D"), Msg.PickedTool({ tool: "draw" }));
    assert.isUndefined(press("D", { shift: true }));
    assert.isUndefined(press("d", { alt: true }));
    // Tests run as a Mac: Command+Z undoes; Control and Alt with it do not.
    assert.deepStrictEqual(press("Z", { meta: true }), Msg.PressedUndo());
    assert.isUndefined(press("z", { ctrl: true }));
    assert.isUndefined(press("z", { meta: true, alt: true }));
    assert.isUndefined(press("z", { meta: true, ctrl: true }));
  });

  it("undo works on a non-Latin layout by its physical key, as apps/web (#61949)", () => {
    assert.deepStrictEqual(press("я", { meta: true }, "KeyZ"), Msg.PressedUndo());
    assert.deepStrictEqual(press("ז", { meta: true }, "KeyZ"), Msg.PressedUndo());
    assert.isUndefined(press("я", { meta: true, shift: true }, "KeyZ"));
  });
});
