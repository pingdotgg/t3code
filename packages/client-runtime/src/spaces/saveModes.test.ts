import { expect, it } from "vite-plus/test";

import { spaceSaveToPageModes } from "./saveModes.ts";

it("offers each save mode only when the server decodes its payload", () => {
  expect(spaceSaveToPageModes(undefined)).toEqual({ create: false, append: false, tables: false });
  expect(spaceSaveToPageModes({ version: 2 })).toEqual({
    create: false,
    append: false,
    tables: false,
  });
  expect(spaceSaveToPageModes({ version: 2, features: { pageDuplicate: true } })).toEqual({
    create: true,
    append: false,
    tables: false,
  });
  expect(spaceSaveToPageModes({ version: 2, features: { appendBlocks: true } })).toEqual({
    create: false,
    append: true,
    tables: false,
  });
  expect(
    spaceSaveToPageModes({ version: 1, features: { pageDuplicate: true, appendBlocks: true } }),
  ).toEqual({ create: false, append: false, tables: false });
});

it("turns Markdown tables into blocks only when the server knows them", () => {
  expect(spaceSaveToPageModes({ version: 2, features: { tables: true } }).tables).toBe(true);
  expect(spaceSaveToPageModes({ version: 2 }).tables).toBe(false);
  expect(spaceSaveToPageModes({ version: 1, features: { tables: true } }).tables).toBe(false);
});
