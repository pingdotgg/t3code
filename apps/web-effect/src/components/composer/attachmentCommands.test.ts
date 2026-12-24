import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import { localPreviewUrl, threadContextAttachment } from "./attachmentCommands.ts";

it.effect("a staged SVG previews from a data URL, not an object URL on the app's origin", () =>
  Effect.gen(function* () {
    const file = new File(["<svg/>"], "logo.svg", { type: "" });
    const url = Option.getOrThrow(yield* localPreviewUrl(file));
    assert.strictEqual(url, `data:image/svg+xml;base64,${btoa("<svg/>")}`);
  }),
);

it.effect("a staged HTML page labels only undeclared UTF-8 as UTF-8, as apps/web (#63925)", () =>
  Effect.gen(function* () {
    const cases = [
      { bytes: new TextEncoder().encode("<p>é</p>"), type: "text/html;charset=utf-8" },
      // A declaration wins over valid UTF-8 bytes: ISO-2022-JP is all ASCII.
      {
        bytes: new TextEncoder().encode("<meta charset=iso-2022-jp><p>\x1b$BF|K\\8l\x1b(B</p>"),
        type: "text/html",
      },
      { bytes: new Uint8Array([0x3c, 0x70, 0x3e, 0xe9]), type: "text/html" },
    ];
    for (const { bytes, type } of cases) {
      using createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
      yield* localPreviewUrl(new File([bytes], "page.html", { type: "text/html" }));
      const blob = createObjectURL.mock.calls[0]?.[0];
      assert.strictEqual(blob instanceof Blob ? blob.type : undefined, type);
    }
  }),
);

it("keeps combining marks in dropped thread attachment names (#49090)", () => {
  const transcript = {
    threadId: ThreadId.make("marks-thread"),
    updatedAt: DateTime.makeUnsafe("2026-09-29T00:00:00.000Z"),
    items: [],
  };
  const source = EnvironmentId.make("source");
  assert.match(
    threadContextAttachment(source, { ...transcript, title: "नया फ़ीचर जोड़ें" }).name,
    /^नया फ़ीचर जोड़ें-[a-f0-9]+\.jsonl$/,
  );
  assert.match(
    threadContextAttachment(source, { ...transcript, title: "Café notes/x" }).name,
    /^Café notes_x-[a-f0-9]+\.jsonl$/,
  );
});
