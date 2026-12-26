import { expect, it } from "vite-plus/test";

import { thoughtPreviewDirection } from "./thoughtPreview.ts";

it.each([
  ["هذا نص عربي يشرح الخطة", "rtl"],
  // A link's target is not shown, so it cannot turn a right-to-left label around.
  ["[هذا نص عربي](https://example.com/a/long/english/path/to/somewhere)", "rtl"],
  ["Read [the docs](https://example.com/عربي/عربي/عربي)", "ltr"],
])("a collapsed thought %j reads %s, as apps/web (#61743)", (source, direction) => {
  expect(thoughtPreviewDirection(source)).toBe(direction);
});
