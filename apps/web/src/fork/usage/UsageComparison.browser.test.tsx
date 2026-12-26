import { RegistryContext } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthProvidersManageScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageDay,
  type UsageQuotaHistory,
  type UsageQuotaHistoryInput,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  computeComparisonWindows,
  localDayStartMs,
  shiftUsageDay,
} from "@t3tools/shared/usageCompare";
import { enumerateDays, enumerateHourStarts } from "@t3tools/shared/usageFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";

interface MockEnvInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected?: boolean;
  readonly pinned?: boolean;
  readonly canReadDiagnostics?: boolean;
  readonly settings?: Partial<ServerSettings>;
  readonly providers?: readonly ServerProvider[];
}

function windowKeyOf(
  input: Pick<
    UsageSummaryInput,
    "sinceDay" | "untilDay" | "timeZone" | "resolution" | "sinceTime" | "untilTime"
  >,
) {
  return JSON.stringify({
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    timeZone: input.timeZone,
    resolution: input.resolution,
    sinceTime: input.sinceTime,
    untilTime: input.untilTime,
  });
}

const mocks = vi.hoisted(() => ({
  presentationsAtom: null as unknown as Atom.Writable<Map<EnvironmentId, unknown>>,
  presentationsWithProvidersAtom: null as unknown as Atom.Writable<Map<EnvironmentId, unknown>>,
  keybindingsAtom: null as unknown as Atom.Writable<ServerConfig["keybindings"]>,
  sessionAtoms: new Map<
    string,
    Atom.Writable<AsyncResult.AsyncResult<AuthSessionState, unknown>>
  >(),
  summaryAtoms: new Map<string, Atom.Writable<AsyncResult.AsyncResult<UsageSummary, unknown>>>(),
  quotaAtoms: new Map<string, Atom.Writable<AsyncResult.AsyncResult<UsageQuotaHistory, unknown>>>(),
  settingsAtoms: new Map<string, Atom.Writable<ServerSettings>>(),
  configAtoms: new Map<string, Atom.Writable<ServerConfig | null>>(),
  modelFilterAtoms: new Map<string, Atom.Atom<undefined>>(),
  summaryResolver: null as
    | ((
        envId: EnvironmentId,
        input: UsageSummaryInput,
      ) => AsyncResult.AsyncResult<UsageSummary, unknown>)
    | null,
  quotaResolver: null as
    | ((
        envId: EnvironmentId,
        input: UsageQuotaHistoryInput,
      ) => AsyncResult.AsyncResult<UsageQuotaHistory, unknown>)
    | null,
  refreshCalls: [] as Array<{
    readonly environmentIds: readonly EnvironmentId[];
    readonly input: UsageSummaryInput;
  }>,
  refreshProvidersSpy: vi.fn(),
}));

vi.mock(import("~/state/presentation"), async (original) => {
  const [actual, { Atom }] = await Promise.all([original(), import("effect/reactivity")]);
  mocks.presentationsAtom = Atom.make(new Map<EnvironmentId, unknown>()).pipe(Atom.keepAlive);
  mocks.presentationsWithProvidersAtom = Atom.make(new Map<EnvironmentId, unknown>()).pipe(
    Atom.keepAlive,
  );
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: mocks.presentationsAtom as never,
      presentationsWithProvidersAtom: mocks.presentationsWithProvidersAtom as never,
    },
  };
});

vi.mock(import("~/state/session"), async (original) => {
  const [actual, { AsyncResult, Atom }] = await Promise.all([
    original(),
    import("effect/reactivity"),
  ]);
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: ((envId: EnvironmentId) => {
        let atom = mocks.sessionAtoms.get(envId);
        if (!atom) {
          atom = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
            AsyncResult.success({
              authenticated: true,
              sessionId: `session-${envId}`,
              role: "owner",
              scopes: [AuthDiagnosticsReadScope, AuthProvidersManageScope],
            } as unknown as AuthSessionState),
          ).pipe(Atom.keepAlive);
          mocks.sessionAtoms.set(envId, atom);
        }
        return atom;
      }) as never,
    },
    readEnvironmentScope: () => true,
  };
});

vi.mock(import("~/state/server"), async (original) => {
  const [actual, { AsyncResult, Atom }] = await Promise.all([
    original(),
    import("effect/reactivity"),
  ]);
  mocks.keybindingsAtom = Atom.make<ServerConfig["keybindings"]>([]).pipe(Atom.keepAlive);
  return {
    ...actual,
    primaryServerKeybindingsAtom: mocks.keybindingsAtom as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      usageSummary: (({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: UsageSummaryInput;
      }) => {
        const key = `${environmentId}\0${windowKeyOf(input)}`;
        let atom = mocks.summaryAtoms.get(key);
        if (!atom) {
          const initial = mocks.summaryResolver
            ? mocks.summaryResolver(environmentId, input)
            : AsyncResult.initial<UsageSummary>(true);
          atom = Atom.make(initial).pipe(Atom.keepAlive);
          mocks.summaryAtoms.set(key, atom);
        }
        return atom;
      }) as never,
      usageQuotaHistory: (({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: UsageQuotaHistoryInput;
      }) => {
        const key = `${environmentId}\0${JSON.stringify(input)}`;
        let atom = mocks.quotaAtoms.get(key);
        if (!atom) {
          const initial = mocks.quotaResolver
            ? mocks.quotaResolver(environmentId, input)
            : AsyncResult.initial<UsageQuotaHistory>(true);
          atom = Atom.make(initial).pipe(Atom.keepAlive);
          mocks.quotaAtoms.set(key, atom);
        }
        return atom;
      }) as never,
      usageModelFilterAtom: ((envId: EnvironmentId) => {
        let atom = mocks.modelFilterAtoms.get(envId);
        if (!atom) {
          atom = Atom.make(undefined).pipe(Atom.keepAlive);
          mocks.modelFilterAtoms.set(envId, atom);
        }
        return atom;
      }) as never,
      settingsValueAtom: ((envId: EnvironmentId) => {
        let atom = mocks.settingsAtoms.get(envId);
        if (!atom) {
          atom = Atom.make(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive);
          mocks.settingsAtoms.set(envId, atom);
        }
        return atom;
      }) as never,
      configValueAtom: ((envId: EnvironmentId) => {
        let atom = mocks.configAtoms.get(envId);
        if (!atom) {
          atom = Atom.make<ServerConfig | null>(null).pipe(Atom.keepAlive);
          mocks.configAtoms.set(envId, atom);
        }
        return atom;
      }) as never,
      refreshProviders: "refreshProviders" as never,
    },
  };
});

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => {
    if (command === "refreshProviders") {
      return async (args: unknown) => {
        mocks.refreshProvidersSpy(args);
        return AsyncResult.success(undefined);
      };
    }
    return async () => AsyncResult.success(undefined);
  }) as never,
}));

vi.mock(import("~/hooks/useEnvironmentPin"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSetEnvironmentPinned: () => () => {},
  };
});

vi.mock(import("@t3tools/client-runtime/state/usage"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    refreshUsage: async ({
      environmentIds,
      input,
    }: {
      environmentIds: readonly EnvironmentId[];
      input: UsageSummaryInput;
    }) => {
      mocks.refreshCalls.push({ environmentIds, input });
    },
    refreshUsageLimits: async () => {},
  };
});

import { UsagePage } from "~/components/usage/UsagePage";

function makeMockSummary(input: {
  readonly window: UsageSummaryInput;
  readonly buckets: readonly UsageBucket[];
  readonly sources?: readonly UsageSource[];
}): UsageSummary {
  const providers = new Set(input.buckets.map((b) => b.provider));
  const sources: readonly UsageSource[] =
    input.sources ??
    [...providers].map((provider) => ({
      fingerprint: {
        hostId: "local-host",
        provider,
        resolvedHomePath: `/home/demo/.${provider}`,
        volumeId: "vol-1",
      },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: Math.max(
        1,
        input.buckets.filter((b) => b.provider === provider).reduce((s, b) => s + b.sessions, 0),
      ),
      message: null,
    }));

  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-08-15T14:30:00.000Z",
    timeZone: input.window.timeZone,
    sinceDay: input.window.sinceDay,
    untilDay: input.window.untilDay,
    buckets: input.buckets,
    sources,
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 50 },
    scanDurationMs: 2,
  };
}

function makeBucket(overrides: Partial<UsageBucket> = {}): UsageBucket {
  return {
    day: "2026-08-15" as UsageDay,
    provider: "claude",
    model: "claude-sonnet-4-5",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 900,
      cacheCreationTokens: 0,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    costUsd: 10,
    cacheSavingsUsd: 2,
    costSource: "modelPriced",
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

function configureEnvironments(envs: readonly MockEnvInput[]) {
  const presMap = new Map<EnvironmentId, unknown>();
  const withProvidersMap = new Map<EnvironmentId, unknown>();

  for (const env of envs) {
    const serverConfig = {
      providers: env.providers ?? [],
      usageLimitSources: [],
      settings: { ...DEFAULT_SERVER_SETTINGS, ...env.settings },
    };
    const presentation = {
      entry: {
        pinned: env.pinned === true,
        target: { label: env.label },
      },
      connection: { phase: env.connected === false ? "offline" : "connected" },
      serverConfig,
    };
    presMap.set(env.environmentId, presentation);
    withProvidersMap.set(env.environmentId, presentation);

    let sessionAtom = mocks.sessionAtoms.get(env.environmentId);
    if (!sessionAtom) {
      sessionAtom = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
        AsyncResult.initial<AuthSessionState>(true),
      ).pipe(Atom.keepAlive);
      mocks.sessionAtoms.set(env.environmentId, sessionAtom);
    }
    appAtomRegistry.set(
      sessionAtom,
      AsyncResult.success({
        authenticated: true,
        sessionId: `session-${env.environmentId}`,
        role: "owner",
        scopes:
          env.canReadDiagnostics === false
            ? []
            : [AuthDiagnosticsReadScope, AuthProvidersManageScope],
      } as unknown as AuthSessionState),
    );

    let settingsAtom = mocks.settingsAtoms.get(env.environmentId);
    if (!settingsAtom) {
      settingsAtom = Atom.make(serverConfig.settings).pipe(Atom.keepAlive);
      mocks.settingsAtoms.set(env.environmentId, settingsAtom);
    }
    appAtomRegistry.set(settingsAtom, serverConfig.settings);

    let configAtom = mocks.configAtoms.get(env.environmentId);
    if (!configAtom) {
      configAtom = Atom.make<ServerConfig | null>(null).pipe(Atom.keepAlive);
      mocks.configAtoms.set(env.environmentId, configAtom);
    }
    appAtomRegistry.set(configAtom, serverConfig as unknown as ServerConfig);
  }

  appAtomRegistry.set(mocks.presentationsAtom, presMap);
  appAtomRegistry.set(mocks.presentationsWithProvidersAtom, withProvidersMap);
}

function setSummaryForWindow(
  environmentId: EnvironmentId,
  input: UsageSummaryInput,
  result: AsyncResult.AsyncResult<UsageSummary, unknown>,
) {
  const key = `${environmentId}\0${windowKeyOf(input)}`;
  let atom = mocks.summaryAtoms.get(key);
  if (!atom) {
    atom = Atom.make(result).pipe(Atom.keepAlive);
    mocks.summaryAtoms.set(key, atom);
  } else {
    appAtomRegistry.set(atom, result);
  }
}

function createUsageTestScope(initialNowMs: number) {
  localStorage.clear();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  mocks.summaryAtoms.clear();
  mocks.quotaAtoms.clear();
  mocks.summaryResolver = null;
  mocks.quotaResolver = null;
  mocks.refreshCalls.length = 0;
  mocks.refreshProvidersSpy.mockReset();
  let currentNowMs = initialNowMs;
  const RealDate = globalThis.Date;
  const FrozenDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return args.length === 0
        ? new target(currentNowMs)
        : Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      return args.length === 0
        ? new RealDate(currentNowMs).toString()
        : Reflect.apply(target, thisArg, args);
    },
  });
  const dateStub = stubGlobal("Date", FrozenDate);
  const nowSpy = vi.spyOn(RealDate, "now").mockImplementation(() => currentNowMs);
  return {
    setNow(epochMs: number) {
      currentNowMs = epochMs;
    },
    [Symbol.dispose]() {
      nowSpy.mockRestore();
      dateStub[Symbol.dispose]();
      localStorage.clear();
    },
  };
}

function seedPreferences(prefs: {
  metric: "cost" | "tokens" | "limits";
  windowDays: 1 | 7 | 30 | 90;
  comparePreset?: "off" | "today" | "3d" | "7d" | "30d" | "90d" | "custom";
}) {
  localStorage.setItem("t3code:usage-page-preferences:v1", JSON.stringify(prefs));
}

describe("UsagePage comparison & quota cycle history (Chromium)", () => {
  const env1 = EnvironmentId.make("env-1");
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  it("charts imported fallbacks and combines mapped usage with its native provider", async () => {
    using _scope = createUsageTestScope(Date.UTC(2026, 7, 15, 12));
    configureEnvironments([{ environmentId: env1, label: "Desk" }]);
    mocks.summaryResolver = (_id, window) => {
      const summary = makeMockSummary({
        window,
        buckets: [makeBucket({ day: window.untilDay, sourcePath: "/home/demo/.claude" })],
      });
      const source = summary.sources[0]!;
      const providers = ["omp", "9router", "claude"] as const;
      return AsyncResult.success({
        ...summary,
        importedBuckets: providers.map((provider) => ({
          ...makeBucket({ day: window.untilDay, sourcePath: "/import", model: provider }),
          provider,
        })),
        importedSources: providers.map((provider) => ({
          ...source,
          fingerprint: { ...source.fingerprint, provider, resolvedHomePath: "/import" },
        })),
      });
    };
    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "off" });
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
    );
    const chart = page
      .getByRole("table")
      .filter({ has: page.getByRole("columnheader", { name: "OMP" }) });
    await expect.element(chart.getByRole("columnheader", { name: "9Router" })).toBeInTheDocument();
    expect(chart.getByRole("row").last().element().textContent).toMatch(
      /20\.00.*10\.00.*10\.00.*40\.00/,
    );
  });

  it("verifies Today vs Yesterday matched elapsed, Full yesterday toggle, 00:05 early bar, 00:00:20 valid sub-minute window, and <1s guard", async () => {
    await page.viewport(1280, 800);
    const todayDay = "2026-08-15" as UsageDay;
    const yesterdayDay = shiftUsageDay(todayDay, -1);
    const todayStart = localDayStartMs(todayDay, browserTz);

    // 1) 14:30 local -> matched elapsed ($15 vs $10 = +50%) + inline Full yesterday ($25) + Full yesterday toggle ($15 vs $25 = -40%).
    const middayMs = todayStart + 14.5 * 3_600_000;
    using scope = createUsageTestScope(middayMs);
    configureEnvironments([{ environmentId: env1, label: "Desk" }]);

    const elapsedWindows = computeComparisonWindows(
      { preset: "today", todayMode: "elapsed" },
      middayMs,
      browserTz,
    );
    const fullWindows = computeComparisonWindows(
      { preset: "today", todayMode: "full" },
      middayMs,
      browserTz,
    );

    mocks.summaryResolver = (_id, input) => {
      if (input.resolution === "hour" && input.sinceDay === todayDay) {
        const hours = enumerateHourStarts(input.sinceTime!, input.untilTime!);
        return AsyncResult.success(
          makeMockSummary({
            window: input,
            buckets: hours.map((h, i) =>
              makeBucket({
                day: todayDay,
                hourStart: h,
                costUsd: i === 0 ? 15 : 0,
                records: i === 0 ? 1 : 0,
                sessions: i === 0 ? 1 : 0,
              }),
            ),
          }),
        );
      }
      if (input.resolution === "hour" && input.sinceDay === yesterdayDay) {
        const hours = enumerateHourStarts(input.sinceTime!, input.untilTime!);
        return AsyncResult.success(
          makeMockSummary({
            window: input,
            buckets: hours.map((h, i) =>
              makeBucket({
                day: yesterdayDay,
                hourStart: h,
                costUsd: i === 0 ? 10 : 0,
                records: i === 0 ? 1 : 0,
                sessions: i === 0 ? 1 : 0,
              }),
            ),
          }),
        );
      }
      // Full yesterday daily baseline = $25
      if (input.resolution === "day" && input.sinceDay === yesterdayDay) {
        return AsyncResult.success(
          makeMockSummary({
            window: input,
            buckets: [makeBucket({ day: yesterdayDay, costUsd: 25 })],
          }),
        );
      }
      return AsyncResult.success(
        makeMockSummary({
          window: input,
          buckets: [makeBucket({ day: todayDay, costUsd: 15 })],
        }),
      );
    };

    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "today" });
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );
    void elapsedWindows;
    void fullWindows;

    await expect.element(page.getByText("$15.00").first()).toBeVisible();
    await expect.element(page.getByText("+50%").first()).toBeVisible();
    await expect.element(page.getByText("Full yesterday: $25.00")).toBeVisible();

    await page.getByRole("button", { name: "Full yesterday" }).click();
    await expect.element(page.getByText("-40%").first()).toBeVisible();

    await page.getByRole("button", { name: "Match elapsed time" }).click();
    await expect.element(page.getByText("+50%").first()).toBeVisible();

    // 2) 00:05 early-window single-bucket bar (slotCount < 2 -> single-bucket-comparison-bars).
    await screen.unmount();
    localStorage.clear();
    mocks.summaryAtoms.clear();
    const early0005 = todayStart + 5 * 60_000;
    scope.setNow(early0005);
    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "today" });

    await using screen0005 = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );
    await expect.element(page.getByText("Early window (5m elapsed)")).toBeVisible();
    expect(document.querySelector('[data-slot="single-bucket-comparison-bars"]')).not.toBeNull();

    // 3) 00:00:20 valid sub-minute query (>= 1000ms) succeeds without hitting <1s guard.
    await screen0005.unmount();
    localStorage.clear();
    mocks.summaryAtoms.clear();
    scope.setNow(todayStart + 20_000);
    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "today" });

    await using screen20s = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );
    await expect.element(page.getByText("Early window (1m elapsed)")).toBeVisible();
    await expect.element(page.getByText("Day just started")).not.toBeInTheDocument();

    // 4) 00:00:00.500 (< 1s) triggers Day just started guard cleanly.
    await screen20s.unmount();
    localStorage.clear();
    mocks.summaryAtoms.clear();
    scope.setNow(todayStart + 500);
    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "today" });

    await using _screenTooEarly = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );
    await expect.element(page.getByText("Day just started")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Less than 1 second has elapsed today. Comparison starts once today has measurable time.",
        ),
      )
      .toBeVisible();
  });

  it("handles 3d and 7d spans with Today in progress, Completed days only toggle, daily breakdown, and 6-tile Totals", async () => {
    await page.viewport(1280, 800);
    const todayDay = "2026-08-15" as UsageDay;
    const todayStart = localDayStartMs(todayDay, browserTz);
    using _scope = createUsageTestScope(todayStart + 12 * 3_600_000);
    configureEnvironments([{ environmentId: env1, label: "Desk" }]);

    mocks.summaryResolver = (_id, input) => {
      const days = enumerateDays(input.sinceDay, input.untilDay);
      const isCurrentSpan =
        input.untilDay === todayDay || input.untilDay === shiftUsageDay(todayDay, -1);
      const perDayCost = isCurrentSpan ? 10 : 5;
      return AsyncResult.success(
        makeMockSummary({
          window: input,
          buckets: days.map((day) =>
            makeBucket({
              day: day as UsageDay,
              costUsd: perDayCost,
              cacheSavingsUsd: isCurrentSpan ? 3 : 1,
              totals: {
                uncachedInputTokens: isCurrentSpan ? 100 : 300,
                cachedInputTokens: isCurrentSpan ? 900 : 700,
                cacheCreationTokens: 0,
                outputTokens: 50,
                reasoningTokens: 0,
              },
            }),
          ),
        }),
      );
    };

    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "3d" });
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    await expect.element(page.getByText("Today in progress")).toBeVisible();
    await expect
      .element(page.getByText("3-day spans may compare different weekdays"))
      .toBeVisible();
    await expect.element(page.getByText("$30.00").first()).toBeVisible();
    await expect.element(page.getByText("+100%").first()).toBeVisible();

    // 6-tile Totals preserves Cache savings AND adds Cache hit (90% vs 70% = +20 pp).
    await expect.element(page.getByText("Processed tokens")).toBeVisible();
    await expect.element(page.getByText("Cached input")).toBeVisible();
    await expect.element(page.getByText("Uncached input")).toBeVisible();
    await expect.element(page.getByText("Output", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Cache savings")).toBeVisible();
    await expect.element(page.getByText("Cache hit")).toBeVisible();
    await expect.element(page.getByText("+20 pp").first()).toBeVisible();

    // Switch to 7 days and toggle Completed days only.
    await page.getByRole("combobox", { name: "Comparison preset" }).click();
    await page.getByRole("option", { name: "7 days" }).click();
    await expect.element(page.getByText("$70.00").first()).toBeVisible();
    await expect.element(page.getByText("Today in progress")).toBeVisible();

    await page.getByRole("button", { name: "Completed days only" }).click();
    await expect.element(page.getByText("Today in progress")).not.toBeInTheDocument();

    // Switch Breakdown to Day and verify comparison columns.
    await page.getByRole("button", { name: "Day" }).click();
    const timeRegion = page.getByRole("region", { name: "Usage comparison by time" });
    await expect.element(timeRegion).toBeVisible();
    await expect.element(timeRegion.getByText("Current (USD)")).toBeVisible();
    await expect.element(timeRegion.getByText("Baseline (USD)")).toBeVisible();

    // Metric-aligned Time table switches to Tokens headers.
    await page.getByRole("button", { name: "Tokens" }).click();
    await expect.element(timeRegion.getByText("Current (Tokens)")).toBeVisible();
    await expect.element(timeRegion.getByText("Baseline (Tokens)")).toBeVisible();
  });

  it("renders Custom unequal 5d vs 7d warning, day suffixes, daily-avg %, trailing dashes, zero baselines, missing/offline env intersection, and mixed unpriced", async () => {
    await page.viewport(1280, 800);
    const todayDay = "2026-08-15" as UsageDay;
    const todayStart = localDayStartMs(todayDay, browserTz);
    using _scope = createUsageTestScope(todayStart + 12 * 3_600_000);

    const env2 = EnvironmentId.make("env-2");
    configureEnvironments([
      { environmentId: env1, label: "Desk", settings: { usageHistoryRetentionDays: 30 } },
      { environmentId: env2, label: "Laptop", settings: { usageHistoryRetentionDays: 30 } },
    ]);

    mocks.summaryResolver = (envId, input) => {
      const span = enumerateDays(input.sinceDay, input.untilDay).length;
      if (envId === env2 && input.untilDay <= "2026-08-08") {
        // Offline / errored in baseline window -> excluded via healthy(A) ∩ healthy(B).
        return AsyncResult.fail(new Error("Host unreachable"));
      }
      const isBaseline5to7 = input.sinceDay === "2026-08-01";
      const days = enumerateDays(input.sinceDay, input.untilDay);
      if (isBaseline5to7 || span === 7) {
        // 7d baseline: $70 ($10/day) for claude; codex absent (0 -> +X = New); unpriced model absent.
        return AsyncResult.success(
          makeMockSummary({
            window: input,
            buckets: days.map((day) =>
              makeBucket({
                day: day as UsageDay,
                provider: "claude",
                model: "claude-sonnet-4-5",
                costUsd: envId === env1 ? 10 : 0,
                records: 1,
              }),
            ),
          }),
        );
      }
      // 5d current: $100 ($20/day, +100%/day) for claude + new codex + unpriced model.
      return AsyncResult.success(
        makeMockSummary({
          window: input,
          buckets: days.flatMap((day, index) => [
            makeBucket({
              day: day as UsageDay,
              provider: "claude",
              model: "claude-sonnet-4-5",
              costUsd: envId === env1 ? 20 : 5,
              records: 1,
            }),
            ...(index === 0 && envId === env1
              ? [
                  makeBucket({
                    day: day as UsageDay,
                    provider: "codex",
                    model: "gpt-5.4",
                    costUsd: 15,
                    records: 1,
                  }),
                  makeBucket({
                    day: day as UsageDay,
                    provider: "codex",
                    model: "gpt-5.6-unpriced",
                    costUsd: 0,
                    costSource: "unpriced",
                    records: 2,
                    unpricedRecords: 2,
                    unpricedTokens: 500,
                  }),
                ]
              : []),
          ]),
        }),
      );
    };

    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "custom" });
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    const dayCellPattern = (day: number) => new RegExp(`(?:^|\\D)${day}(?:st|nd|rd|th)?(?:\\D|$)`);

    // Pick Custom current (Aug 11 - Aug 15 = 5d) by clicking end day first to reset active 7d range, then start day, and Custom baseline (Aug 1 - Aug 7 = 7d).
    await page.getByRole("button", { name: "Select current date range" }).click();
    await page
      .getByRole("grid")
      .getByRole("button", { name: dayCellPattern(15) })
      .first()
      .click();
    await page
      .getByRole("grid")
      .getByRole("button", { name: dayCellPattern(11) })
      .first()
      .click();
    await page.getByRole("button", { name: "Done" }).click();

    await page.getByRole("combobox", { name: "Baseline comparison mode" }).click();
    await page.getByRole("option", { name: "Custom baseline dates" }).click();
    await page.getByRole("button", { name: "Select custom baseline date range" }).click();
    await page
      .getByRole("grid")
      .getByRole("button", { name: dayCellPattern(1) })
      .first()
      .click();
    await page
      .getByRole("grid")
      .getByRole("button", { name: dayCellPattern(7) })
      .first()
      .click();
    await page.getByRole("button", { name: "Done" }).click();

    // Unequal span alert + day suffixes + suppressed raw total % + daily avg % + excluded env alert + partial unpriced alert.
    await expect.element(page.getByText("Unequal spans: 5 days vs 7 days")).toBeVisible();
    await expect.element(page.getByText(/\(5d\) vs .* \(7d\)/)).toBeVisible();
    await expect.element(page.getByText("/day").first()).toBeVisible();
    await expect.element(page.getByText("Excluded from comparison (Laptop)")).toBeVisible();
    await expect.element(page.getByText("1 of 2 environments")).toBeVisible();
    await expect.element(page.getByText("Partial estimate: unpriced records")).toBeVisible();
    await expect.element(page.getByText("New").first()).toBeVisible();
    await expect.element(page.getByText("Unpriced").first()).toBeVisible();

    // Time table shows trailing "-" rows for Period A on days 6 & 7.
    await page.getByRole("button", { name: "Day" }).click();
    const timeRegion = page.getByRole("region", { name: "Usage comparison by time" });
    await expect.element(timeRegion.getByRole("cell", { name: "-" }).first()).toBeVisible();

    // Now make env-1 ALSO fail in baseline -> baselineUnavailable ("Comparison baseline unavailable", NEVER "$0.00").
    const baseline7Window = computeComparisonWindows(
      {
        preset: "custom",
        customRange: { sinceDay: "2026-08-11" as UsageDay, untilDay: "2026-08-15" as UsageDay },
        baselineMode: "custom",
        customBaseline: { sinceDay: "2026-08-01" as UsageDay, untilDay: "2026-08-07" as UsageDay },
      },
      todayStart + 12 * 3_600_000,
      browserTz,
    ).baseline.input;
    setSummaryForWindow(env1, baseline7Window, AsyncResult.fail(new Error("Timeout")));
    await expect.element(page.getByText("Comparison baseline unavailable")).toBeVisible();
    await expect.element(page.getByText("Baseline unavailable")).toBeVisible();

    // Switching to 30 days triggers pre-retention warning (> 30-day retention).
    await page.getByRole("combobox", { name: "Comparison preset" }).click();
    await page.getByRole("option", { name: "30 days" }).click();
    await expect.element(page.getByText("Baseline extends beyond 30-day retention")).toBeVisible();
  });

  it("prevents pairKey race (7d->30d with slow B), unifies Y-scale when peakB > peakA, defaults Total 2-curve + Split toggle, updates sr-only table, and opens dual-period UsageModelDialog", async () => {
    await page.viewport(1280, 800);
    const todayDay = "2026-08-15" as UsageDay;
    const todayStart = localDayStartMs(todayDay, browserTz);
    const nowMs = todayStart + 12 * 3_600_000;
    using _scope = createUsageTestScope(nowMs);
    configureEnvironments([{ environmentId: env1, label: "Desk" }]);

    const w7 = computeComparisonWindows({ preset: "7d" }, nowMs, browserTz);
    const w30 = computeComparisonWindows({ preset: "30d" }, nowMs, browserTz);

    const make2ProviderBuckets = (days: readonly string[], claudeCost: number, codexCost: number) =>
      days.flatMap((day) => [
        makeBucket({
          day: day as UsageDay,
          provider: "claude",
          model: "claude-sonnet-4-5",
          costUsd: claudeCost,
        }),
        makeBucket({
          day: day as UsageDay,
          provider: "codex",
          model: "gpt-5.4",
          costUsd: codexCost,
        }),
      ]);

    const days7A = enumerateDays(w7.current.sinceDay, w7.current.untilDay);
    const days7B = enumerateDays(w7.baseline.sinceDay, w7.baseline.untilDay);
    const days30A = enumerateDays(w30.current.sinceDay, w30.current.untilDay);
    const days30B = enumerateDays(w30.baseline.sinceDay, w30.baseline.untilDay);

    setSummaryForWindow(
      env1,
      w7.current.input,
      AsyncResult.success(
        makeMockSummary({ window: w7.current.input, buckets: make2ProviderBuckets(days7A, 5, 5) }),
      ),
    );
    // Baseline 7d peak ($500) >> Current 7d peak ($10) -> tests unified max(peakA, peakB) Y-axis scale.
    setSummaryForWindow(
      env1,
      w7.baseline.input,
      AsyncResult.success(
        makeMockSummary({
          window: w7.baseline.input,
          buckets: make2ProviderBuckets(days7B, 400, 100),
        }),
      ),
    );
    setSummaryForWindow(
      env1,
      w30.current.input,
      AsyncResult.success(
        makeMockSummary({
          window: w30.current.input,
          buckets: make2ProviderBuckets(days30A, 10, 0),
        }),
      ),
    );
    // 30d baseline starts PENDING (`initial(true)`) to verify pairKey race guard!
    setSummaryForWindow(env1, w30.baseline.input, AsyncResult.initial<UsageSummary>(true));

    seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "7d" });
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    // Unified Y-axis scale covers Baseline 7d peak ($500/day -> $3,500 total) without clipping.
    await expect.element(page.getByText("$70.00").first()).toBeVisible();
    await expect.element(page.getByText("Current Total")).toBeVisible();
    await expect.element(page.getByText("Baseline Total")).toBeVisible();
    expect(document.body.textContent).toContain("$500.00");

    // sr-only table includes dual Period A / Current / Period B / Baseline / Delta headers.
    expect(document.querySelector(".sr-only table caption")?.textContent).toBe(
      "Daily cost comparison",
    );
    const srHeaders = [...document.querySelectorAll(".sr-only table thead th")].map(
      (th) => th.textContent,
    );
    expect(srHeaders).toEqual(["Period A", "Current", "Period B", "Baseline", "Delta"]);

    // Split by provider toggle switches legend away from Total overlay.
    await page.getByRole("button", { name: "Split by provider" }).click();
    await expect.element(page.getByText("Current Total")).not.toBeInTheDocument();

    // Switch 7d -> 30d while B(30d) is pending: MUST show A(30d) ($300.00) + "Loading baseline…", NEVER mixing A(30d) with stale B(7d)!
    await page.getByRole("combobox", { name: "Comparison preset" }).click();
    await page.getByRole("option", { name: "30 days" }).click();
    await expect.element(page.getByText("$300.00").first()).toBeVisible();
    await expect.element(page.getByText("Loading baseline…").first()).toBeVisible();
    expect(document.body.textContent).not.toContain("$3,500.00");

    // Now resolve B(30d) ($150.00 -> +100%).
    setSummaryForWindow(
      env1,
      w30.baseline.input,
      AsyncResult.success(
        makeMockSummary({
          window: w30.baseline.input,
          buckets: make2ProviderBuckets(days30B, 5, 0),
        }),
      ),
    );
    await expect.element(page.getByText("Loading baseline…")).not.toBeInTheDocument();
    await expect.element(page.getByText("+100%").first()).toBeVisible();

    // Open dual-period UsageModelDialog.
    await page.getByRole("button", { name: /claude-sonnet-4-5/ }).click();
    const dialog = page.getByRole("dialog", { name: "claude-sonnet-4-5" });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText("vs $150.00")).toBeVisible();
    await expect.element(dialog.getByText("+100%").first()).toBeVisible();
    await userEvent.keyboard("{Escape}");
  });

  it("shows OMP percentages without a live meter, token attribution or a native account", async () => {
    const observedAt = "2026-08-15T12:00:00.000Z";
    using _scope = createUsageTestScope(Date.parse(observedAt));
    configureEnvironments([{ environmentId: env1, label: "Desk" }]);
    mocks.quotaResolver = () =>
      AsyncResult.success<UsageQuotaHistory>({
        trackingSince: observedAt,
        capacityStatus: "unavailable",
        generatedAt: observedAt,
        scopes: [],
        snapshots: [],
        cycles: [
          {
            id: 1,
            sourceKind: "provider",
            scopeTargetKey: "omp:codex:abc12345deadbeef",
            accountScopeKey: "omp:abc12345deadbeef",
            driver: ProviderDriverKind.make("codex"),
            windowId: "omp:1234",
            windowKind: "weekly",
            windowLabel: "Weekly",
            resetsAt: null,
            windowDurationMins: 10080,
            startedAt: observedAt,
            closedAt: null,
            peakUsedPercent: 37,
            lastUsedPercent: 37,
            lastObservedAt: observedAt,
            sampleCount: 1,
            completeness: "partial",
            msBeforeReset: null,
            observationBadgeKind: "lastObserved",
            observationLabel: "Last observed",
            capacityStatus: "unavailable",
          },
        ],
      });
    seedPreferences({ metric: "limits", windowDays: 30 });
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );
    await page.getByRole("button", { name: /OMP · Cycle history/ }).click();
    await expect.element(page.getByText(/abc12345 · Weekly · Desk/)).toBeVisible();
    await expect.element(page.getByText("37% used")).toBeVisible();
    expect(document.body.innerText).not.toMatch(/View tokens|T3-recorded usage only|\/1%|deadbeef/);
  });

  it("renders Limits Cycle history disclosure with observation timing, pp delta, Capacity: Unavailable, and View tokens jump", async () => {
    await page.viewport(1280, 800);
    const todayDay = "2026-08-15" as UsageDay;
    const todayStart = localDayStartMs(todayDay, browserTz);
    const nowMs = todayStart + 12 * 3_600_000;
    using _scope = createUsageTestScope(nowMs);

    const claudeInstanceId = ProviderInstanceId.make("claude-main");
    configureEnvironments([
      {
        environmentId: env1,
        label: "Desk",
        providers: [
          {
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            enabled: true,
            installed: true,
            version: "2.1.0",
            status: "ready",
            auth: { status: "authenticated", email: "user@example.com" },
            checkedAt: new Date(nowMs).toISOString(),
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: new Date(nowMs).toISOString(),
              windows: [
                {
                  id: "session",
                  kind: "session",
                  label: "5h Session",
                  usedPercent: 64,
                  windowDurationMins: 300,
                  resetsAt: new Date(nowMs + 2 * 3_600_000).toISOString(),
                },
              ],
            },
          },
        ],
      },
    ]);

    mocks.quotaResolver = () =>
      AsyncResult.success<UsageQuotaHistory>({
        trackingSince: "2026-08-01T00:00:00.000Z",
        capacityStatus: "unavailable",
        generatedAt: new Date(nowMs).toISOString(),
        scopes: [
          {
            sourceKind: "provider",
            scopeTargetKey: `provider:${claudeInstanceId}`,
            driver: ProviderDriverKind.make("claudeAgent"),
            epochId: "epoch-1",
            identityFingerprint: null,
            lastAuthStatus: "authenticated",
            trackingSince: "2026-08-01T00:00:00.000Z",
            lastObservedAt: new Date(nowMs - 5 * 60_000).toISOString(),
            capacityStatus: "unavailable",
          },
        ],
        cycles: [
          {
            id: 2,
            sourceKind: "provider",
            scopeTargetKey: `provider:${claudeInstanceId}`,
            accountScopeKey: "epoch-1",
            driver: ProviderDriverKind.make("claudeAgent"),
            windowId: "session",
            windowKind: "session",
            windowLabel: "5h Session",
            resetsAt: new Date(nowMs + 2 * 3_600_000).toISOString(),
            windowDurationMins: 300,
            startedAt: "2026-08-15T07:00:00.000Z",
            closedAt: null,
            peakUsedPercent: 64,
            lastUsedPercent: 64,
            lastObservedAt: new Date(nowMs - 5 * 60_000).toISOString(),
            sampleCount: 4,
            completeness: "complete",
            msBeforeReset: 2 * 3_600_000 + 5 * 60_000,
            observationBadgeKind: "lastObserved",
            observationLabel: "Last observed: 64% (5m ago)",
            capacityStatus: "unavailable",
          },
          {
            id: 1,
            sourceKind: "provider",
            scopeTargetKey: `provider:${claudeInstanceId}`,
            accountScopeKey: "epoch-1",
            driver: ProviderDriverKind.make("claudeAgent"),
            windowId: "session",
            windowKind: "session",
            windowLabel: "5h Session",
            resetsAt: "2026-08-14T12:00:00.000Z",
            windowDurationMins: 300,
            startedAt: "2026-08-14T07:00:00.000Z",
            closedAt: "2026-08-14T12:00:00.000Z",
            peakUsedPercent: 52,
            lastUsedPercent: 52,
            lastObservedAt: "2026-08-14T11:48:00.000Z",
            sampleCount: 5,
            completeness: "complete",
            msBeforeReset: 12 * 60_000,
            observationBadgeKind: "atReset",
            observationLabel: "At reset",
            capacityStatus: "unavailable",
          },
        ],
        snapshots: [],
      });
    mocks.summaryResolver = (_id, input) =>
      AsyncResult.success(
        makeMockSummary({ window: input, buckets: [makeBucket({ day: input.sinceDay })] }),
      );

    seedPreferences({ metric: "limits", windowDays: 30 });
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    await page.getByRole("button", { name: /Cycle history/ }).click();
    await expect.element(page.getByText(/Last observed: 64%/)).toBeVisible();
    await expect.element(page.getByText("At reset")).toBeVisible();
    await expect.element(page.getByText("+12 pp")).toBeVisible();
    await expect.element(page.getByText("Capacity: Unavailable")).toBeVisible();
    await expect.element(page.getByText(/T3-recorded usage only/)).toBeVisible();

    // "View tokens" jumps directly to Tokens tab in Custom comparison mode.
    await page.getByRole("button", { name: "View tokens" }).first().click();
    await expect
      .element(page.getByRole("combobox", { name: "Comparison preset" }))
      .toHaveTextContent("Custom");
    await expect.element(page.getByText("Processed tokens").first()).toBeVisible();
  });

  it("supports keyboard navigation, non-color delta indicators, and responsive 1280px and 720px viewports without horizontal overflow", async () => {
    const todayDay = "2026-08-15" as UsageDay;
    const todayStart = localDayStartMs(todayDay, browserTz);
    using _scope = createUsageTestScope(todayStart + 12 * 3_600_000);
    configureEnvironments([{ environmentId: env1, label: "Desk" }]);
    mocks.summaryResolver = (_id, input) =>
      AsyncResult.success(
        makeMockSummary({
          window: input,
          buckets: [
            makeBucket({
              day: input.sinceDay,
              ...(input.resolution === "hour" && input.sinceTime !== undefined
                ? { hourStart: input.sinceTime }
                : {}),
              costUsd: input.sinceDay === todayDay ? 20 : 10,
            }),
          ],
        }),
      );

    for (const width of [1280, 720] as const) {
      await page.viewport(width, 800);
      localStorage.clear();
      mocks.summaryAtoms.clear();
      seedPreferences({ metric: "cost", windowDays: 7, comparePreset: "today" });
      await using screen = await render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <UsagePage />
        </RegistryContext.Provider>,
        { router: "/usage" },
      );

      // Wait for rendered usage comparison before inspecting synchronous DOM attributes.
      await expect.element(page.getByText("+100%").first(), { timeout: 4_000 }).toBeVisible();
      const deltaBadge = document.querySelector('[aria-label*="increased by"]');
      expect(deltaBadge).not.toBeNull();
      expect(deltaBadge?.querySelector("svg[aria-hidden]")).not.toBeNull();
      expect(deltaBadge?.textContent).toContain("+");

      // Zero horizontal page overflow at both wide (1280px) and narrow (720px) viewports.
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

      if (width === 1280) {
        // Keyboard navigation across ToggleGroup and Custom Calendar Popover.
        const elapsedToggle = page.getByRole("button", { name: "Match elapsed time" });
        await elapsedToggle.click();
        await userEvent.keyboard("{ArrowRight}");
        const fullYesterdayBtn = page.getByRole("button", { name: "Full yesterday" });
        await expect.element(fullYesterdayBtn).toHaveFocus();
        await userEvent.keyboard("{Enter}");
        await expect.element(fullYesterdayBtn).toHaveAttribute("aria-pressed", "true");

        await page.getByRole("combobox", { name: "Comparison preset" }).click();
        await page.getByRole("option", { name: "Custom" }).click();
        const rangeTrigger = page.getByRole("button", { name: "Select current date range" });
        await rangeTrigger.click();
        await expect.element(page.getByRole("grid")).toBeVisible();
        await userEvent.keyboard("{Escape}");
        await expect.element(page.getByRole("grid")).not.toBeInTheDocument();
      }
      await screen.unmount();
    }
  });
});
