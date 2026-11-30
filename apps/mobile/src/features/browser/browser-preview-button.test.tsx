import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as GT from "gt-react-native";
import { beforeAll, expect, it, vi } from "vite-plus/test";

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

// Mobile's Vite config swaps in a test build of gt-react-native that also exposes GT's singletons.
const { getI18nConfig, getReactI18nCache, getReadonlyConditionStore } = GT as typeof GT & {
  getI18nConfig(): object;
  getReadonlyConditionStore(): object;
};
type Catalog = Parameters<ReturnType<typeof getReactI18nCache>["updateTranslations"]>[0][string];

// Those singletons are initialized once for English; add Russian to the same instances.
beforeAll(() => {
  Object.assign(getI18nConfig(), { locales: ["en", "ru"] });
  getReactI18nCache().updateTranslations({ ru: ru as Catalog });
  Object.assign(getReadonlyConditionStore(), { locale: "ru" });
});

it.each([
  [1, "Открыта одна вкладка"],
  [21, "Открыто вкладок: 21"],
  [22, "Открыто вкладок: 22"],
])("labels %i open tabs in the expanded Russian pill", (count, label) => {
  expect(
    renderToStaticMarkup(<BrowserPreviewButton count={count} compact={false} onPress={() => {}} />),
  ).toBe(label);
});
