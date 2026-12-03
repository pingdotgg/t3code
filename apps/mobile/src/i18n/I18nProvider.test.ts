import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: () => null,
}));
vi.mock("../state/preferences", () => ({
  mobilePreferencesAtom: {},
}));

import { loadBundledCatalogSync } from "./I18nProvider";

describe("I18nProvider bundled catalog loader", () => {
  it("loads English as empty catalog and non-English bundled catalogs synchronously", () => {
    expect(loadBundledCatalogSync("en")).toEqual({});

    const es = loadBundledCatalogSync("es");
    expect(Object.keys(es).length).toBeGreaterThan(0);
  });
});
