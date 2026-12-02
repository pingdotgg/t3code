import type { initializeGT } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import turkish from "./translations/tr.json";

const initialize = vi.hoisted(() => vi.fn<typeof initializeGT>());
vi.mock("gt-react", () => ({ initializeGT: initialize }));

it("configures lazy catalogs for Turkish and English", async () => {
  const { initializeI18n } = await import("./initializeI18n");
  initializeI18n();

  expect(initialize).toHaveBeenCalledOnce();
  const call = initialize.mock.lastCall;
  if (!call) throw new Error("Expected GT to be initialized");
  const [config] = call;
  expect(config).toMatchObject({
    defaultLocale: "en",
    locales: expect.arrayContaining(["en", "tr"]),
  });
  await expect(config.loadTranslations?.("en")).resolves.toEqual({});
  await expect(config.loadTranslations?.("tr")).resolves.toEqual(turkish);
  await expect(config.loadTranslations?.("und")).rejects.toThrow();
});
