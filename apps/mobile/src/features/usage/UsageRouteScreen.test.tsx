import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { USAGE_CONTRACT_VERSION } from "@t3tools/contracts";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { expect, it, vi } from "vite-plus/test";

import { TotalsSection } from "./UsageRouteScreen";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("@react-navigation/native", () => ({}));
vi.mock("react-native-reanimated", () => ({}));
vi.mock("react-native-safe-area-context", () => ({}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({}));
vi.mock("../../components/ui/RefreshControl", () => ({}));
vi.mock("../../components/ui/ScreenScrollView", () => ({}));
vi.mock("../../components/ui/SegmentedControl", () => ({}));
vi.mock("../../lib/appState", () => ({}));
vi.mock("../../native/v5-workspace-context", () => ({}));
vi.mock("../../state/usage", () => ({}));
vi.mock("../layout/workspace-content-width", () => ({}));
vi.mock("../settings/components/SettingsScreen", () => ({}));
vi.mock("./ChatGptUsageSummary", () => ({}));
vi.mock("./UsageAccessCard", () => ({}));
vi.mock("./UsageDailyChart", () => ({}));
vi.mock("./UsageLimitsPooled", () => ({}));
vi.mock("./UsageLimitsSection", () => ({}));
vi.mock("./usageProviders", () => ({}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

// 1097 is the cache_creation_input_tokens of the Claude transcript fixture in UsageService.test.ts.
it.each([
  [1097, "1.10K tokens written to cache"],
  [1, "1 token written to cache"],
  [2, "2 tokens written to cache"],
])("labels %i cache-write tokens under Uncached input", (cacheCreationTokens, detail) => {
  const merged = { ...mergeUsage([], USAGE_CONTRACT_VERSION), cacheCreationTokens };
  expect(
    renderToStaticMarkup(<TotalsSection merged={merged} isPast24Hours={false} columns={2} />),
  ).toContain(`<p>Uncached input</p><p>0</p><p>${detail}</p>`);
});
