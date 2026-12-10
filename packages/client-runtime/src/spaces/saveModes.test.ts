import { expect, it } from "vite-plus/test";

import { spaceSaveToPageModes } from "./saveModes.ts";

it("offers each save mode only when the server decodes its payload", () => {
  expect(spaceSaveToPageModes(undefined)).toEqual({ create: false, append: false });
  expect(spaceSaveToPageModes({ version: 2 })).toEqual({ create: false, append: false });
  expect(spaceSaveToPageModes({ version: 2, features: { pageDuplicate: true } })).toEqual({
    create: true,
    append: false,
  });
  expect(spaceSaveToPageModes({ version: 2, features: { appendBlocks: true } })).toEqual({
    create: false,
    append: true,
  });
  expect(
    spaceSaveToPageModes({ version: 1, features: { pageDuplicate: true, appendBlocks: true } }),
  ).toEqual({ create: false, append: false });
});
