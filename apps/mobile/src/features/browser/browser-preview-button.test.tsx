import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { initializeGT } from "gt-react-native/testing";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";

import ru from "../../i18n/translations/ru.json";

import { BrowserPreviewButton } from "./browser-preview-button";

vi.mock("react-native", () => ({
  Pressable: ({ children }: { children?: ReactNode }) => <>{children}</>,
  View: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

// The testing entry renders this catalog with no provider and no native module.
beforeAll(() => initializeGT({ defaultLocale: "en", locale: "ru", translations: { ru } }));
afterAll(() => initializeGT());

// Russian puts 21 in the plural category of 1, so the pill picks its wording from the count itself.
it.each([
  [1, "Открыта одна вкладка"],
  [21, "Открыто вкладок: 21"],
  [22, "Открыто вкладок: 22"],
])("labels %i open tabs in the expanded Russian pill", (count, label) => {
  expect(
    renderToStaticMarkup(<BrowserPreviewButton count={count} compact={false} onPress={() => {}} />),
  ).toBe(label);
});
