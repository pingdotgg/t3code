import { afterEach, assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.effect(
  "copies through desktop, which works while the window is unfocused, as apps/web (#50492)",
  () =>
    Effect.gen(function* () {
      const written: Array<Uint8Array> = [];
      const clipboard = vi.fn();
      vi.resetModules();
      vi.stubGlobal("window", {
        desktopBridge: {
          writeClipboardPng: async (png: Uint8Array) => {
            written.push(png);
          },
        },
      });
      vi.stubGlobal("navigator", { clipboard: { write: clipboard } });
      const { copyImage } = yield* Effect.promise(() => import("./imageActions.ts"));
      const MediaReader = yield* Effect.promise(() => import("../../services/MediaReader.ts"));

      yield* copyImage("data:image/png;base64,cG5n").pipe(Effect.provide(MediaReader.layerBrowser));

      assert.deepStrictEqual(written, [new TextEncoder().encode("png")]);
      assert.strictEqual(clipboard.mock.calls.length, 0);
    }),
);
