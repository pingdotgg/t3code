import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { localPreviewUrl } from "./attachmentCommands.ts";

it.effect("a staged SVG previews from a data URL, not an object URL on the app's origin", () =>
  Effect.gen(function* () {
    const file = new File(["<svg/>"], "logo.svg", { type: "" });
    const url = Option.getOrThrow(yield* localPreviewUrl(file));
    assert.strictEqual(url, `data:image/svg+xml;base64,${btoa("<svg/>")}`);
  }),
);
