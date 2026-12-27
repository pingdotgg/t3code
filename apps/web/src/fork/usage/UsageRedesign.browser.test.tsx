import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageDay,
  type UsageReportingKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { enumerateDays, makeWindow } from "@t3tools/shared/usageFormat";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { CoinsIcon, DollarSignIcon, GaugeIcon } from "lucide-react";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { DitheringPreview } from "~/components/settings/DitheringPreview";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { UsageBreakdown } from "~/components/usage/UsageBreakdownTable";
import { UsageDateRangePicker } from "~/components/usage/UsageDateRangePicker";
import { LimitViewMenu } from "~/components/usage/UsageLimitControls";
import { UsageLimitsPooled } from "~/components/usage/UsageLimitsPooled";
import { UsageSummary as UsageSummarySection } from "~/components/usage/UsageSummary";
import { UsageTotals } from "~/components/usage/UsageTotals";
import {
  DEFAULT_LIMITS_VIEW,
  type UsageChartView,
  type UsageLimitsDetail,
  type UsageLimitsView,
} from "~/components/usage/usagePagePreferences";
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { type EnvironmentQuotaHistoryStatus } from "~/state/usage";

const NOW_ISO = "2026-08-15T14:30:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const TODAY = "2026-08-15" as UsageDay;
const ENV_ID = EnvironmentId.make("env-desktop");
const EMPTY_QUOTA_HISTORY = new Map<EnvironmentId, EnvironmentQuotaHistoryStatus>();

function makeProviders(): readonly ServerProvider[] {
  return [
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity Pro",
      enabled: true,
      installed: true,
      version: "1.5.26",
      status: "ready",
      auth: { status: "authenticated", email: "fatih@studio.dev", label: "Ultra" },
      checkedAt: NOW_ISO,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: NOW_ISO,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 42,
            resetsAt: new Date(NOW_MS + 2.5 * 3_600_000).toISOString(),
            windowDurationMins: 5 * 60,
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 64,
            resetsAt: new Date(NOW_MS + 3.2 * 86_400_000).toISOString(),
            windowDurationMins: 7 * 24 * 60,
          },
        ],
      },
    },
    {
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
      displayName: "Cursor Team",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "team@studio.dev", label: "Pro" },
      checkedAt: NOW_ISO,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: NOW_ISO,
        windows: [
          {
            id: "totalPercentUsed",
            kind: "monthly",
            label: "Overall",
            usedPercent: 38,
            resetsAt: new Date(NOW_MS + 14 * 86_400_000).toISOString(),
            windowDurationMins: 30 * 24 * 60,
          },
        ],
      },
    },
  ];
}

function makeRichSummary(window: UsageSummaryInput): UsageSummary {
  const days = enumerateDays(window.sinceDay, window.untilDay);
  const buckets: UsageBucket[] = [];

  for (let index = 0; index < days.length; index++) {
    const day = days[index] as UsageDay;
    const waveA = 0.55 + Math.sin(index * 0.45) * 0.35 + ((index * 17) % 5) * 0.06;
    const waveB = 0.65 + Math.cos(index * 0.35) * 0.3 + ((index * 23) % 7) * 0.05;
    const waveC = 0.5 + Math.sin(index * 0.7 + 1.2) * 0.35;
    const waveD = 0.45 + Math.cos(index * 0.55 + 2.1) * 0.3;
    buckets.push(
      {
        day,
        provider: "antigravity",
        model: "gemini-4-neon",
        totals: {
          uncachedInputTokens: Math.round(1_200_000 * waveA),
          cachedInputTokens: Math.round(9_800_000 * waveA),
          cacheCreationTokens: Math.round(620_000 * waveA),
          outputTokens: Math.round(480_000 * waveA),
          reasoningTokens: Math.round(290_000 * waveA),
        },
        costUsd: Number((18.4 * waveA).toFixed(2)),
        cacheSavingsUsd: Number((9.2 * waveA).toFixed(2)),
        costSource: "modelPriced",
        records: 48,
        unpricedRecords: 0,
        sessions: 6,
      },
      {
        day,
        provider: "cursor",
        model: "composer-2",
        totals: {
          uncachedInputTokens: Math.round(680_000 * waveB),
          cachedInputTokens: Math.round(4_100_000 * waveB),
          cacheCreationTokens: Math.round(210_000 * waveB),
          outputTokens: Math.round(240_000 * waveB),
          reasoningTokens: Math.round(95_000 * waveB),
        },
        costUsd: Number((9.6 * waveB).toFixed(2)),
        cacheSavingsUsd: Number((4.1 * waveB).toFixed(2)),
        costSource: "modelPriced",
        records: 29,
        unpricedRecords: 0,
        sessions: 4,
      },
      {
        day,
        provider: "opencode",
        model: "qwen3-coder-plus",
        totals: {
          uncachedInputTokens: Math.round(420_000 * waveC),
          cachedInputTokens: Math.round(1_900_000 * waveC),
          cacheCreationTokens: 0,
          outputTokens: Math.round(160_000 * waveC),
          reasoningTokens: 0,
        },
        costUsd: Number((4.8 * waveC).toFixed(2)),
        cacheSavingsUsd: Number((1.3 * waveC).toFixed(2)),
        costSource: "modelPriced",
        records: 15,
        unpricedRecords: 0,
        sessions: 3,
      },
      {
        day,
        provider: "pi",
        model: "gemini-4-helium",
        totals: {
          uncachedInputTokens: Math.round(310_000 * waveD),
          cachedInputTokens: Math.round(1_250_000 * waveD),
          cacheCreationTokens: 0,
          outputTokens: Math.round(115_000 * waveD),
          reasoningTokens: 45_000,
        },
        costUsd: Number((3.1 * waveD).toFixed(2)),
        cacheSavingsUsd: Number((0.9 * waveD).toFixed(2)),
        costSource: "modelPriced",
        records: 11,
        unpricedRecords: 0,
        sessions: 2,
      },
    );
  }

  buckets.push(
    {
      day: TODAY,
      provider: "antigravity",
      model: "gemini-4-argon-lite",
      totals: {
        uncachedInputTokens: 12_000,
        cachedInputTokens: 15_000,
        cacheCreationTokens: 0,
        outputTokens: 4_000,
        reasoningTokens: 0,
      },
      costUsd: 0.14,
      cacheSavingsUsd: 0.02,
      costSource: "modelPriced",
      records: 2,
      unpricedRecords: 0,
      sessions: 1,
    },
    {
      day: TODAY,
      provider: "opencode",
      model: "hy4-flash-nitro",
      totals: {
        uncachedInputTokens: 8_000,
        cachedInputTokens: 11_000,
        cacheCreationTokens: 0,
        outputTokens: 3_000,
        reasoningTokens: 0,
      },
      costUsd: 0.09,
      cacheSavingsUsd: 0.01,
      costSource: "modelPriced",
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    },
    {
      day: TODAY,
      provider: "pi",
      model: "qwen3-flash-mini",
      totals: {
        uncachedInputTokens: 6_000,
        cachedInputTokens: 9_000,
        cacheCreationTokens: 0,
        outputTokens: 2_500,
        reasoningTokens: 0,
      },
      costUsd: 0.05,
      cacheSavingsUsd: 0.01,
      costSource: "modelPriced",
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    },
  );

  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: NOW_ISO,
    timeZone: window.timeZone,
    sinceDay: window.sinceDay,
    untilDay: window.untilDay,
    buckets,
    sources: (["antigravity", "cursor", "opencode", "pi"] as const).map((provider) => ({
      fingerprint: {
        hostId: "local-host",
        provider,
        resolvedHomePath: `/home/demo/.${provider}`,
        volumeId: "vol-1",
      },
      status: "ok" as const,
      scannedFiles: 12,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 14,
      message: null,
    })),
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 120 },
    scanDurationMs: 4,
  };
}

function hasPaintedPixels(canvas: HTMLCanvasElement): boolean {
  if (canvas.width === 0 || canvas.height === 0) return false;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 3; i < data.length; i += 16) {
    if (data[i]! > 0) return true;
  }
  return false;
}

function setupDeterministicBrowser() {
  localStorage.clear();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageDither: true });

  const hour = 3_600_000;
  localStorage.setItem(
    "t3code:limit-history:v1",
    JSON.stringify({
      ["antigravity:fatih@studio.dev\0seven_day"]: [
        [NOW_MS - 60 * hour, 88, NOW_MS + 3.2 * 24 * hour],
        [NOW_MS - 48 * hour, 81, NOW_MS + 3.2 * 24 * hour],
        [NOW_MS - 36 * hour, 72, NOW_MS + 3.2 * 24 * hour],
        [NOW_MS - 24 * hour, 61, NOW_MS + 3.2 * 24 * hour],
        [NOW_MS - 12 * hour, 48, NOW_MS + 3.2 * 24 * hour],
        [NOW_MS - 4 * hour, 40, NOW_MS + 3.2 * 24 * hour],
        [NOW_MS, 36, NOW_MS + 3.2 * 24 * hour],
      ],
      ["cursor:team@studio.dev\0totalPercentUsed"]: [
        [NOW_MS - 72 * hour, 76, NOW_MS + 14 * 24 * hour],
        [NOW_MS - 36 * hour, 69, NOW_MS + 14 * 24 * hour],
        [NOW_MS, 62, NOW_MS + 14 * 24 * hour],
      ],
    }),
  );

  // Instant final-frame rendering in ditherPlot (no 520ms mid-animation blur in screenshots).
  const realMatchMedia = window.matchMedia.bind(window);
  const restoreMatchMedia = stubGlobal("matchMedia", (query: string) => {
    const result = realMatchMedia(query);
    if (query.includes("prefers-reduced-motion")) {
      return {
        ...result,
        matches: true,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as MediaQueryList;
    }
    return result;
  });

  const RealDate = globalThis.Date;
  const FrozenDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return args.length === 0 ? new target(NOW_MS) : Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      return args.length === 0
        ? new RealDate(NOW_MS).toString()
        : Reflect.apply(target, thisArg, args);
    },
    get(target, prop, receiver) {
      if (prop === "now") return () => NOW_MS;
      return Reflect.get(target, prop, receiver);
    },
  });
  const restoreDate = stubGlobal("Date", FrozenDate);

  return {
    [Symbol.dispose]() {
      document.documentElement.classList.remove("dark");
      restoreMatchMedia[Symbol.dispose]();
      restoreDate[Symbol.dispose]();
    },
  };
}

function UsageRedesignHarness({
  initialMetric = "cost",
}: {
  readonly initialMetric?: "cost" | "tokens" | "limits";
}) {
  const [metric, setMetric] = useState<"cost" | "tokens" | "limits">(initialMetric);
  const [windowDays, setWindowDays] = useState<number | null>(30);
  const [chartView, setChartView] = useState<UsageChartView>("share");
  const [pinned, setPinned] = useState<UsageReportingKind | null>(null);
  const [limitsDetail, setLimitsDetail] = useState<UsageLimitsDetail>("simple");
  const [limitsView, setLimitsView] = useState<UsageLimitsView>(DEFAULT_LIMITS_VIEW);

  const shownWindow = makeWindow(windowDays ?? 30, new Date(NOW_MS), "day");
  const days = enumerateDays(shownWindow.sinceDay, shownWindow.untilDay);
  const summary = makeRichSummary(shownWindow);
  const merged = mergeUsage<UsageReportingKind>(
    [{ environmentId: ENV_ID, label: "Desktop", summary }],
    USAGE_CONTRACT_VERSION,
  );
  const activeProviders: readonly UsageReportingKind[] = [
    "antigravity",
    "cursor",
    "opencode",
    "pi",
  ];
  const providersSet = new Set<UsageReportingKind>(activeProviders);
  const presentations = new Map([
    [
      ENV_ID,
      {
        entry: { target: { label: "Desktop" } },
        serverConfig: { providers: makeProviders(), usageLimitSources: [] },
      },
    ],
  ]);

  const toolbar = (
    <div className="flex flex-col gap-2 @xl/usage-page:flex-row @xl/usage-page:items-center">
      <ToggleGroup
        aria-label="Usage metric"
        variant="segmented"
        size="toolbar"
        value={[metric]}
        onValueChange={(next) => {
          const v = next[0];
          if (v === "cost" || v === "tokens" || v === "limits") setMetric(v);
        }}
      >
        <Toggle value="cost">
          <DollarSignIcon className="size-3.5" aria-hidden />
          Cost
        </Toggle>
        <Toggle value="tokens">
          <CoinsIcon className="size-3.5" aria-hidden />
          Tokens
        </Toggle>
        <Toggle value="limits">
          <GaugeIcon className="size-3.5" aria-hidden />
          Limits
        </Toggle>
      </ToggleGroup>
      <div className="ms-auto flex items-center gap-2">
        {metric === "limits" ? (
          <LimitViewMenu
            detail={limitsDetail}
            onDetailChange={setLimitsDetail}
            view={limitsView}
            onViewChange={setLimitsView}
          />
        ) : (
          <UsageDateRangePicker
            presetDays={windowDays}
            window={shownWindow}
            keybindings={[]}
            onSelectPreset={(daysValue) => setWindowDays(daysValue)}
            onSelectRange={() => setWindowDays(null)}
          />
        )}
      </div>
    </div>
  );

  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="min-h-screen bg-background text-foreground">
        <WorkspacePageContainer
          width="expanded"
          className="@container/usage-page flex flex-col gap-8 py-6"
        >
          {toolbar}
          {metric === "limits" ? (
            <UsageLimitsPooled
              presentations={presentations}
              now={NOW_MS}
              simple={limitsDetail === "simple"}
              view={limitsView}
              quotaHistoryByEnvironment={EMPTY_QUOTA_HISTORY}
            />
          ) : (
            <div className="flex flex-col gap-10">
              <UsageSummarySection
                pinned={pinned}
                setPinned={setPinned}
                chartView={chartView}
                onChartViewChange={setChartView}
                merged={merged}
                metric={metric}
                shownWindow={shownWindow}
                days={days}
                hours={[]}
                hour12={false}
                activeProviders={activeProviders}
                providersWithDataA={providersSet}
                providersWithDataB={new Set()}
                loadingProviders={new Set()}
                loading={false}
                showChatGptSharing={false}
                quotaHistoryByEnvironment={EMPTY_QUOTA_HISTORY}
                comparison={null}
              />
              <UsageTotals merged={merged} metric={metric} loading={false} />
              <UsageBreakdown
                merged={merged}
                metric={metric}
                shownWindow={shownWindow}
                hours={[]}
                hour12={false}
                activeProviders={activeProviders}
                loading={false}
                loadingProviders={new Set()}
                quotaHistoryByEnvironment={EMPTY_QUOTA_HISTORY}
                quotaHistoryPending={false}
                comparison={null}
                onSelectModel={() => {}}
              />
            </div>
          )}
        </WorkspacePageContainer>
      </div>
    </RegistryContext.Provider>
  );
}

describe("UsagePage Better T3 redesign (desktop Chromium)", () => {
  it("renders dithered Share/Amount charts, provider pin, date range picker, minor-model folding, and Tokens tab in dark & light themes", async () => {
    using _scope = setupDeterministicBrowser();
    await page.viewport(1280, 800);
    document.documentElement.classList.add("dark");

    await using screen = await render(<UsageRedesignHarness initialMetric="cost" />);

    await expect.element(screen.getByRole("button", { name: /Antigravity/ })).toBeVisible();
    await expect.element(screen.getByText("Cost by type")).toBeVisible();
    await expect.element(screen.getByText("Tokens by type")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Show 3 more/ })).toBeVisible();

    await expect
      .poll(() => {
        const canvases = [...screen.container.querySelectorAll("canvas")];
        return canvases.length >= 1 && canvases.every(hasPaintedPixels);
      })
      .toBe(true);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

    await page.screenshot({ path: "__screenshots__/usage-cost-share-dark-1280.png" });

    await screen.getByRole("button", { name: "Amount" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Amount" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(() => [...screen.container.querySelectorAll("canvas")].every(hasPaintedPixels))
      .toBe(true);
    await page.screenshot({ path: "__screenshots__/usage-cost-amount-dark-1280.png" });

    const antigravityRow = screen.getByRole("button", { name: /Antigravity/ }).first();
    await antigravityRow.click();
    await expect.element(antigravityRow).toHaveAttribute("aria-pressed", "true");
    await antigravityRow.click();
    await expect.element(antigravityRow).toHaveAttribute("aria-pressed", "false");

    await screen.getByRole("button", { name: /Show 3 more/ }).click();
    await expect.element(screen.getByText("gemini-4-argon-lite")).toBeVisible();
    await expect.element(screen.getByText("hy4-flash-nitro")).toBeVisible();
    await expect.element(screen.getByText("qwen3-flash-mini")).toBeVisible();

    const rangeTrigger = screen.getByRole("button", { name: /30 days/ }).first();
    await rangeTrigger.click();
    await expect.element(page.getByRole("button", { name: /7 days/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    await screen.getByRole("button", { name: "Share" }).click();
    document.documentElement.classList.remove("dark");
    await expect
      .poll(() => [...screen.container.querySelectorAll("canvas")].every(hasPaintedPixels))
      .toBe(true);
    await page.screenshot({ path: "__screenshots__/usage-cost-share-light-1280.png" });

    await screen.getByRole("button", { name: "Tokens" }).click();
    await expect.element(screen.getByText("Tokens by type")).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("renders Limits Simple verdict meters, Detailed burn-rate forecast, what-if future usage, and smooth fallback", async () => {
    using _scope = setupDeterministicBrowser();
    await page.viewport(1280, 800);
    document.documentElement.classList.add("dark");

    await using screen = await render(<UsageRedesignHarness initialMetric="limits" />);

    await expect.element(screen.getByRole("heading", { name: /Antigravity/ })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: /Grok Build/ })).toBeVisible();
    expect(
      screen.container.querySelectorAll('[data-slot="usage-meter-fill"]').length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      screen.container.querySelectorAll('[data-slot="usage-meter-mark"]').length,
    ).toBeGreaterThanOrEqual(3);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

    await page.screenshot({ path: "__screenshots__/usage-limits-simple-dark-1280.png" });

    await screen.getByRole("button", { name: /Limits view/ }).click();
    await page.getByRole("menuitemradio", { name: "Detailed" }).click();
    await expect.element(screen.getByText("Runs out").first()).toBeVisible();
    await expect.element(screen.getByText("Burn rate, last 6h").first()).toBeVisible();
    await expect.element(screen.getByText("Now").first()).toBeVisible();
    await expect
      .poll(() => {
        const canvases = [...screen.container.querySelectorAll("canvas")];
        return canvases.length >= 1 && canvases.every(hasPaintedPixels);
      })
      .toBe(true);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    await page.screenshot({ path: "__screenshots__/usage-limits-detailed-dark-1280.png" });

    await screen.getByRole("button", { name: /Limits view/ }).click();
    await page.getByRole("menuitem", { name: /Future usage/ }).hover();
    await page.getByRole("menuitemradio", { name: "Twice as much" }).click();
    await expect.element(screen.getByText("Future usage").first()).toBeVisible();
    await expect.element(screen.getByText("Twice as much").first()).toBeVisible();

    document.documentElement.classList.remove("dark");
    await expect
      .poll(() => [...screen.container.querySelectorAll("canvas")].every(hasPaintedPixels))
      .toBe(true);
    await page.screenshot({ path: "__screenshots__/usage-limits-detailed-light-1280.png" });

    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageDither: false });
    await expect
      .poll(() => [...screen.container.querySelectorAll("canvas")].every(hasPaintedPixels))
      .toBe(true);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("renders the Dithering settings preview in dotted and smooth modes", async () => {
    await page.viewport(1280, 800);
    await using screen = await render(
      <div className="flex gap-4 p-4">
        <DitheringPreview dither />
        <DitheringPreview dither={false} />
      </div>,
    );
    expect(screen.container.querySelectorAll("svg circle").length).toBeGreaterThan(20);
  });
});
