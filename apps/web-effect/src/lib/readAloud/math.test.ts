import * as NodeModule from "node:module";

import { assert, it, vi } from "@effect/vitest";
import { readAloudText } from "@t3tools/shared/read-aloud";

import { prepareReadAloudMath } from "./math.ts";

it("reads rendered formulas the way screen readers say them, and TeX when math shows as text, as apps/web", async () => {
  // Node has no DOM: the engine falls back to the XML DOM it requires, as on the server.
  const require = NodeModule.createRequire(import.meta.resolve("speech-rule-engine"));
  vi.stubGlobal("require", require);
  // The bundled rules must win over the engine's own download, as apps/web.
  const download = vi.fn();
  vi.stubGlobal("fetch", download);
  const markdown =
    "The loss is $x^2 + y^2$ over $n$ samples.\n\n$$\n\\frac{a}{b}\n$$\n\nPrices stay $5 and $10.";
  const speakMath = await prepareReadAloudMath(markdown, {
    mathRenderingEnabled: true,
    locale: "en",
  });
  assert.strictEqual(download.mock.calls.length, 0);
  assert.strictEqual(
    readAloudText(markdown, true, { math: speakMath }),
    "The loss is x squared plus y squared over n samples.\na over b.\nPrices stay $5 and $10.",
  );

  assert.isUndefined(prepareReadAloudMath(markdown, { mathRenderingEnabled: false, locale: "en" }));
  assert.include(readAloudText(markdown, true), "$x^2 + y^2$");
});
