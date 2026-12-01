import type { initializeGTSPA } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import turkish from "./translations/tr.json";

const initialize = vi.hoisted(() => vi.fn<typeof initializeGTSPA>());
vi.mock("gt-react", () => ({ initializeGTSPA: initialize }));

it("configures lazy catalogs and forwards GT language changes to the app", async () => {
  const { initializeI18n } = await import("./initializeI18n");
  const onLocaleRequest = vi.fn();
  initializeI18n(onLocaleRequest);

  expect(initialize).toHaveBeenCalledOnce();
  const call = initialize.mock.lastCall;
  if (!call) throw new Error("Expected GT to be initialized");
  const [config] = call;
  expect(config).toMatchObject({
    locale: "en",
    defaultLocale: "en",
    locales: expect.arrayContaining(["en", "tr"]),
    cacheExpiryTime: null,
  });
  await expect(config.loadTranslations?.("en")).resolves.toEqual({});
  await expect(config.loadTranslations?.("tr")).resolves.toEqual(turkish);
  config._reload?.({ locale: "tr", region: undefined, enableI18n: true });
  expect(onLocaleRequest).toHaveBeenCalledExactlyOnceWith("tr");
});
