import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { localPreviewUrl, threadContextAttachment } from "./attachmentCommands.ts";

it.effect("a staged SVG previews from a data URL, not an object URL on the app's origin", () =>
  Effect.gen(function* () {
    const file = new File(["<svg/>"], "logo.svg", { type: "" });
    const url = Option.getOrThrow(yield* localPreviewUrl(file));
    assert.strictEqual(url, `data:image/svg+xml;base64,${btoa("<svg/>")}`);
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
