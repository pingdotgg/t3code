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
  type UsageQuotaPeriod,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";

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
  quotaRequests: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: UsageQuotaHistoryInput;
  }>,
  quotaResolver: null as
    | ((
        envId: EnvironmentId,
        input: UsageQuotaHistoryInput,
      ) => AsyncResult.AsyncResult<UsageQuotaHistory, unknown>)
    | null,
  summaryResolver: null as
    | ((envId: EnvironmentId, input: UsageSummaryInput) => UsageSummary)
    | null,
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
        const key = `${environmentId}\0${JSON.stringify(input)}`;
        let atom = mocks.summaryAtoms.get(key);
        if (!atom) {
          const resolved: UsageSummary = mocks.summaryResolver
            ? mocks.summaryResolver(environmentId, input)
            : {
                contractVersion: USAGE_CONTRACT_VERSION,
                readAt: "2026-08-15T12:00:00.000Z",
                timeZone: input.timeZone,
                sinceDay: input.sinceDay,
                untilDay: input.untilDay,
                buckets: [],
                sources: [],
                pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 10 },
                scanDurationMs: 1,
              };
          atom = Atom.make<AsyncResult.AsyncResult<UsageSummary, unknown>>(
            AsyncResult.success<UsageSummary>(resolved),
          ).pipe(Atom.keepAlive);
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
        mocks.quotaRequests.push({ environmentId, input });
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
  useAtomCommand: (() => async () => AsyncResult.success(undefined)) as never,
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
    refreshUsage: async () => {},
    refreshUsageLimits: async () => {},
  };
});

import { useUsageQuotaHistory } from "~/state/usage";
import { UsageLimitsSection } from "~/components/usage/UsageLimits";
import { UsageLimitsPooled } from "~/components/usage/UsageLimitsPooled";
import { UsagePage } from "~/components/usage/UsagePage";

const NOW_MS = Date.parse("2026-08-15T12:00:00.000Z");
const ENV_ID = EnvironmentId.make("env-limits-rpc");
const CODEX_ID = ProviderInstanceId.make("codex-main");

function makeCodexProvider(): ServerProvider {
  return {
    instanceId: CODEX_ID,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated", email: "user@example.com" },
    checkedAt: new Date(NOW_MS).toISOString(),
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: new Date(NOW_MS).toISOString(),
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5h Session",
          usedPercent: 50,
          windowDurationMins: 300,
          resetsAt: "2026-08-15T15:00:00.000Z",
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 30,
          windowDurationMins: 10_080,
          resetsAt: "2026-08-20T00:00:00.000Z",
        },
      ],
    },
  };
}

function makeServerGatedQuotaHistory(input: UsageQuotaHistoryInput): UsageQuotaHistory {
  const includeEfficiency = input.includeTokenEfficiency === true;
  const closedCycleBase = {
    id: 1,
    sourceKind: "provider" as const,
    scopeTargetKey: `provider:${CODEX_ID}`,
    accountScopeKey: "epoch-1",
    driver: ProviderDriverKind.make("codex"),
    windowId: "primary",
    windowKind: "session" as const,
    windowLabel: "5h Session",
    resetsAt: "2026-08-15T10:00:00.000Z",
    windowDurationMins: 300,
    startedAt: "2026-08-15T05:00:00.000Z",
    closedAt: "2026-08-15T10:00:00.000Z",
    peakUsedPercent: 50,
    lastUsedPercent: 50,
    lastObservedAt: "2026-08-15T09:50:00.000Z",
    sampleCount: 4,
    completeness: "complete" as const,
    msBeforeReset: 10 * 60_000,
    observationBadgeKind: "atReset" as const,
    observationLabel: "At reset",
    capacityStatus: "unavailable" as const,
  };
  return {
    trackingSince: "2026-08-01T00:00:00.000Z",
    capacityStatus: "unavailable",
    generatedAt: new Date(NOW_MS).toISOString(),
    scopes: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${CODEX_ID}`,
        driver: ProviderDriverKind.make("codex"),
        epochId: "epoch-1",
        identityFingerprint: null,
        lastAuthStatus: "authenticated",
        trackingSince: "2026-08-01T00:00:00.000Z",
        lastObservedAt: "2026-08-15T11:55:00.000Z",
        capacityStatus: "unavailable",
      },
    ],
    ...(includeEfficiency
      ? {
          windowEfficiencies: [
            {
              sourceKind: "provider",
              scopeTargetKey: `provider:${CODEX_ID}`,
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("codex"),
              windowId: "primary",
              windowKind: "session",
              windowLabel: "5h Session",
              resetsAt: "2026-08-15T15:00:00.000Z",
              windowDurationMins: 300,
              usedPercent: 50,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 1_800_000,
                tokens: 90_000_000,
                percentUsed: 50,
                windowStart: "2026-08-15T10:00:00.000Z",
                windowEnd: "2026-08-15T12:00:00.000Z",
                costUsd: 85.2,
                costUsdPerPercent: 1.42,
              },
            },
            {
              sourceKind: "provider",
              scopeTargetKey: `provider:${CODEX_ID}`,
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("codex"),
              windowId: "secondary",
              windowKind: "weekly",
              windowLabel: "Weekly",
              resetsAt: "2026-08-20T00:00:00.000Z",
              windowDurationMins: 10_080,
              usedPercent: 30,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 45_200,
                tokens: 1_356_000,
                percentUsed: 30,
                windowStart: "2026-08-13T00:00:00.000Z",
                windowEnd: "2026-08-15T12:00:00.000Z",
              },
            },
          ],
        }
      : {}),
    cycles: [
      includeEfficiency
        ? {
            ...closedCycleBase,
            tokenEfficiency: {
              kind: "estimate",
              tokensPerPercent: 1_200_000,
              tokens: 60_000_000,
              percentUsed: 50,
              windowStart: "2026-08-15T05:00:00.000Z",
              windowEnd: "2026-08-15T10:00:00.000Z",
            },
          }
        : closedCycleBase,
    ],
    snapshots: [],
  };
}

function setupEnvironment(options?: {
  readonly extraProviders?: readonly ServerProvider[];
  readonly summaryResolver?: (envId: EnvironmentId, input: UsageSummaryInput) => UsageSummary;
  readonly quotaResolver?: (
    envId: EnvironmentId,
    input: UsageQuotaHistoryInput,
  ) => AsyncResult.AsyncResult<UsageQuotaHistory, unknown>;
}) {
  localStorage.clear();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  mocks.summaryAtoms.clear();
  mocks.quotaAtoms.clear();
  mocks.quotaRequests.length = 0;
  mocks.summaryResolver = options?.summaryResolver ?? null;
  mocks.quotaResolver =
    options?.quotaResolver ??
    ((_envId, input) => AsyncResult.success(makeServerGatedQuotaHistory(input)));

  const provider = makeCodexProvider();
  const serverConfig = {
    providers: [provider, ...(options?.extraProviders ?? [])],
    usageLimitSources: [],
    settings: DEFAULT_SERVER_SETTINGS,
  };
  const presentation = {
    entry: { pinned: false, target: { label: "Desk" } },
    connection: { phase: "connected" },
    serverConfig,
  };
  appAtomRegistry.set(mocks.presentationsAtom, new Map([[ENV_ID, presentation]]));
  appAtomRegistry.set(mocks.presentationsWithProvidersAtom, new Map([[ENV_ID, presentation]]));
  mocks.sessionAtoms.set(
    ENV_ID,
    Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
      AsyncResult.success({
        authenticated: true,
        sessionId: `session-${ENV_ID}`,
        role: "owner",
        scopes: [AuthDiagnosticsReadScope, AuthProvidersManageScope],
      } as unknown as AuthSessionState),
    ).pipe(Atom.keepAlive),
  );
  mocks.settingsAtoms.set(ENV_ID, Atom.make(serverConfig.settings).pipe(Atom.keepAlive));
  mocks.configAtoms.set(
    ENV_ID,
    Atom.make<ServerConfig | null>(serverConfig as unknown as ServerConfig).pipe(Atom.keepAlive),
  );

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
  });
  const dateStub = stubGlobal("Date", FrozenDate);
  const nowSpy = vi.spyOn(RealDate, "now").mockImplementation(() => NOW_MS);
  return {
    presentations: new Map([[ENV_ID, presentation]]),
    [Symbol.dispose]() {
      nowSpy.mockRestore();
      dateStub[Symbol.dispose]();
      localStorage.clear();
    },
  };
}

describe("Usage Limits includeTokenEfficiency RPC wiring (Chromium)", () => {
  it("compares a weekly-only CLI subscription locally, without skipping a missing baseline", async () => {
    await page.viewport(940, 760);
    const scopeTargetKey = "usageLimitSource:codex-cli:local";
    const accountScopeKey = "cli-epoch";
    const driver = ProviderDriverKind.make("codex");
    const comparisonUsage: UsageQuotaPeriod[] = [];
    for (const [period, hours, current] of [
      ["5h", 5, 30_000],
      ["12h", 12, 75_000],
      ["daily", 24, 50_000],
      ["weekly", 168, 125_000],
    ] as const) {
      for (const age of [2, 1, 0]) {
        const startedAt = new Date(NOW_MS - (age + 1) * hours * 3_600_000).toISOString();
        const endedAt = new Date(NOW_MS - age * hours * 3_600_000).toISOString();
        const rate = age === 0 ? current : 100_000;
        const missing = period === "12h" && age === 1;
        comparisonUsage.push({
          driver,
          scopeTargetKey,
          accountScopeKey,
          windowId: "secondary",
          period,
          startedAt,
          endedAt,
          partial: age === 0,
          usedPercent: missing ? null : 2,
          tokenEfficiency: missing
            ? undefined
            : {
                kind: "estimate",
                tokensPerPercent: rate,
                tokens: rate * 2,
                percentUsed: 2,
                windowStart: startedAt,
                windowEnd: endedAt,
              },
        });
      }
    }
    const generatedAt = new Date(NOW_MS).toISOString();
    using _env = setupEnvironment({
      quotaResolver: (_, input) =>
        AsyncResult.success({
          ...makeServerGatedQuotaHistory(input),
          windowEfficiencies: [
            {
              sourceKind: "usageLimitSource",
              scopeTargetKey,
              accountScopeKey,
              driver,
              windowId: "secondary",
              windowKind: "weekly",
              windowLabel: "Weekly",
              resetsAt: "2026-08-20T00:00:00.000Z",
              windowDurationMins: 10080,
              usedPercent: 17,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 125_000,
                tokens: 2_125_000,
                percentUsed: 17,
                windowStart: "2026-08-13T00:00:00.000Z",
                windowEnd: generatedAt,
              },
            },
          ],
          scopes: [
            {
              sourceKind: "usageLimitSource",
              scopeTargetKey,
              driver,
              epochId: accountScopeKey,
              identityFingerprint: null,
              lastAuthStatus: "authenticated",
              trackingSince: generatedAt,
              lastObservedAt: generatedAt,
              capacityStatus: "unavailable",
            },
          ],
          comparisonUsage: input.comparisonTimeZone ? comparisonUsage : undefined,
        }),
    });
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsageLimitsPooled
          now={NOW_MS}
          presentations={
            new Map([
              [
                ENV_ID,
                {
                  entry: { target: { label: "Desk" } },
                  serverConfig: {
                    providers: [],
                    usageLimitSources: [
                      {
                        id: UsageLimitSourceId.make("codex-cli"),
                        kind: "codexCli",
                        label: "Codex CLI",
                        checkedAt: generatedAt,
                        accounts: [],
                        quotaAccounts: [
                          {
                            id: "local",
                            label: "Pro",
                            windows: [
                              {
                                id: "secondary",
                                kind: "weekly",
                                label: "Weekly",
                                usedPercent: 17,
                                windowDurationMins: 10080,
                                resetsAt: "2026-08-20T00:00:00.000Z",
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            ])
          }
        />
      </RegistryContext.Provider>,
    );
    const daily = screen.getByRole("button", { name: "Daily", exact: true });
    await expect.element(daily).toHaveAttribute("aria-pressed", "true");
    const panel = daily.element().closest<HTMLElement>('[data-slot="quota-yield"]')!;
    const delta = () => panel.querySelector('[data-slot="quota-yield-delta"]')?.textContent;
    expect(delta()).toMatch(/[-−]50%/);
    const reads = mocks.quotaRequests.length;
    await page.screenshot({ path: "__screenshots__/subscription-daily.png" });
    await screen.getByRole("button", { name: "5h", exact: true }).click();
    expect(delta()).toMatch(/[-−]70%/);
    await screen.getByRole("button", { name: "12h", exact: true }).click();
    expect(delta()).toBeUndefined();
    await page.viewport(360, 740);
    await screen.getByRole("button", { name: "Weekly", exact: true }).click();
    expect(delta()).toContain("+25%");
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    await expect
      .element(screen.getByRole("meter", { name: "Weekly" }))
      .toHaveAttribute("aria-valuenow", "83");
    expect(mocks.quotaRequests).toHaveLength(reads);
    await page.screenshot({ path: "__screenshots__/subscription-compact.png" });
  });

  it("UsagePage in Limits mode requests includeTokenEfficiency: true and renders live window + cycle estimates", async () => {
    await page.viewport(1280, 800);
    using _env = setupEnvironment();
    localStorage.setItem(
      "t3code:usage-page-preferences:v1",
      JSON.stringify({ metric: "limits", windowDays: 30, comparePreset: "off" }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    await expect.element(screen.getByText("~1.8M tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("~45.2K tokens / 1%")).toBeVisible();
    expect(mocks.quotaRequests.length).toBeGreaterThanOrEqual(1);
    expect(
      mocks.quotaRequests.every(
        (call) =>
          call.input.includeSnapshots === false &&
          call.input.includeTokenEfficiency === true &&
          call.input.comparisonTimeZone === Intl.DateTimeFormat().resolvedOptions().timeZone,
      ),
    ).toBe(true);

    await screen
      .getByRole("button", { name: /Cycle history/ })
      .first()
      .click();
    await expect.element(screen.getByText("~1.2M tokens / 1%")).toBeVisible();
  });

  it("UsageLimitsSection fallback requests includeTokenEfficiency: true", async () => {
    using _env = setupEnvironment();

    await using sectionScreen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsageLimitsSection
          selectedEnvironmentIds={null}
          hiddenProviders={new Set()}
          now={NOW_MS}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(sectionScreen.getByText("~1.8M tokens / 1%")).toBeVisible();
    expect(mocks.quotaRequests.length).toBeGreaterThanOrEqual(1);
    expect(
      mocks.quotaRequests.every(
        (call) =>
          call.input.includeSnapshots === false &&
          call.input.includeTokenEfficiency === true &&
          call.input.comparisonTimeZone === Intl.DateTimeFormat().resolvedOptions().timeZone,
      ),
    ).toBe(true);
  });

  it("UsageLimitsPooled fallback requests includeTokenEfficiency: true", async () => {
    using env = setupEnvironment();

    await using pooledScreen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsageLimitsPooled presentations={env.presentations} now={NOW_MS} />
      </RegistryContext.Provider>,
    );
    await expect.element(pooledScreen.getByText("~1.8M tokens / 1%")).toBeVisible();
    expect(mocks.quotaRequests.length).toBeGreaterThanOrEqual(1);
    expect(
      mocks.quotaRequests.every(
        (call) =>
          call.input.includeSnapshots === false &&
          call.input.includeTokenEfficiency === true &&
          call.input.comparisonTimeZone === Intl.DateTimeFormat().resolvedOptions().timeZone,
      ),
    ).toBe(true);
  });

  it("useUsageQuotaHistory forwards includeTokenEfficiency on initial read and refresh()", async () => {
    using _env = setupEnvironment();
    let triggerRefresh: (() => Promise<void>) | undefined;
    function HookProbe() {
      const history = useUsageQuotaHistory(null, {
        includeSnapshots: false,
        includeTokenEfficiency: true,
      });
      triggerRefresh = history.refresh;
      const estimate = history.byEnvironment.get(ENV_ID)?.history?.windowEfficiencies?.[0];
      return (
        <div>
          {estimate?.tokenEfficiency.kind === "estimate"
            ? String(estimate.tokenEfficiency.tokensPerPercent)
            : "missing"}
        </div>
      );
    }

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <HookProbe />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("1800000")).toBeVisible();
    const initialCount = mocks.quotaRequests.length;
    expect(initialCount).toBeGreaterThanOrEqual(1);
    await triggerRefresh?.();
    expect(mocks.quotaRequests.length).toBeGreaterThan(initialCount);
    expect(
      mocks.quotaRequests.every(
        (call) =>
          call.input.includeSnapshots === false && call.input.includeTokenEfficiency === true,
      ),
    ).toBe(true);
  });
});

function makeSummaryFromBuckets(
  input: UsageSummaryInput,
  buckets: readonly UsageBucket[],
): UsageSummary {
  const providers = [...new Set(buckets.map((b) => b.provider))];
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: new Date(NOW_MS).toISOString(),
    timeZone: input.timeZone,
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    buckets,
    sources: providers.map((provider) => ({
      fingerprint: {
        hostId: "local-host",
        provider,
        resolvedHomePath: `/home/demo/.${provider}`,
        volumeId: "vol-1",
      },
      status: "ok",
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 1,
      message: null,
    })),
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 50 },
    scanDurationMs: 2,
  };
}

function makeTokenBucket(overrides: Partial<UsageBucket>): UsageBucket {
  return {
    day: "2026-08-14" as UsageDay,
    provider: "codex",
    model: "gpt-5",
    totals: {
      uncachedInputTokens: 2_000_000,
      cachedInputTokens: 500_000,
      cacheCreationTokens: 0,
      outputTokens: 100_000,
      reasoningTokens: 0,
    },
    costUsd: 12,
    cacheSavingsUsd: 1,
    costSource: "modelPriced",
    records: 2,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

describe("Usage Tokens efficiency RPC wiring & UI (Chromium)", () => {
  it("requests includeModelEfficiencies with window bounds and renders per-provider pools, per-model Tokens / 1% with popover, and filter isolation", async () => {
    await page.viewport(1280, 800);
    const agId = ProviderInstanceId.make("ag-main");
    const agProvider: ServerProvider = {
      instanceId: agId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "user@example.com" },
      checkedAt: new Date(NOW_MS).toISOString(),
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: new Date(NOW_MS).toISOString(),
        windows: [
          {
            id: "gemini-pro",
            kind: "session",
            label: "Gemini",
            usedPercent: 20,
            windowDurationMins: 300,
            resetsAt: "2026-08-15T15:00:00.000Z",
          },
          {
            id: "3p-claude",
            kind: "weekly",
            label: "Claude / GPT",
            usedPercent: 10,
            windowDurationMins: 10_080,
            resetsAt: "2026-08-20T00:00:00.000Z",
          },
        ],
      },
    };
    using _env = setupEnvironment({
      extraProviders: [agProvider],
      summaryResolver: (_envId, input) =>
        makeSummaryFromBuckets(input, [
          makeTokenBucket({ provider: "codex", model: "gpt-5" }),
          makeTokenBucket({
            provider: "claude",
            model: "claude-opus-4-6",
            totals: {
              uncachedInputTokens: 1_000_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 50_000,
              reasoningTokens: 0,
            },
          }),
          makeTokenBucket({
            provider: "antigravity",
            model: "gemini-3-pro",
            totals: {
              uncachedInputTokens: 500_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 20_000,
              reasoningTokens: 0,
            },
          }),
          makeTokenBucket({
            provider: "cursor",
            model: "cursor-small",
            totals: {
              uncachedInputTokens: 100_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 10_000,
              reasoningTokens: 0,
            },
          }),
        ]),
      quotaResolver: (_envId, input) => {
        const includeModels = input.includeModelEfficiencies === true;
        return AsyncResult.success<UsageQuotaHistory>({
          trackingSince: "2026-08-01T00:00:00.000Z",
          capacityStatus: "unavailable",
          generatedAt: new Date(NOW_MS).toISOString(),
          scopes: [],
          windowEfficiencies: [
            {
              sourceKind: "provider",
              scopeTargetKey: `provider:${CODEX_ID}`,
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("codex"),
              windowId: "primary",
              windowKind: "session",
              windowLabel: "5h Session",
              resetsAt: "2026-08-15T15:00:00.000Z",
              windowDurationMins: 300,
              usedPercent: 50,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 1_800_000,
                tokens: 90_000_000,
                percentUsed: 50,
                windowStart: "2026-08-15T10:00:00.000Z",
                windowEnd: "2026-08-15T12:00:00.000Z",
                costUsd: 85.2,
                costUsdPerPercent: 1.42,
              },
            },
            {
              sourceKind: "provider",
              scopeTargetKey: `provider:${CODEX_ID}`,
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("codex"),
              windowId: "secondary",
              windowKind: "weekly",
              windowLabel: "Weekly",
              resetsAt: "2026-08-20T00:00:00.000Z",
              windowDurationMins: 10_080,
              plan: "Pro",
              usedPercent: 30,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 22_900_000,
                tokens: 687_000_000,
                percentUsed: 30,
                windowStart: "2026-08-13T00:00:00.000Z",
                windowEnd: "2026-08-15T12:00:00.000Z",
              },
            },
            {
              sourceKind: "provider",
              scopeTargetKey: `provider:${agId}`,
              accountScopeKey: "epoch-ag",
              driver: ProviderDriverKind.make("antigravity"),
              windowId: "gemini-pro",
              windowKind: "session",
              windowLabel: "Gemini",
              resetsAt: "2026-08-15T15:00:00.000Z",
              windowDurationMins: 300,
              usedPercent: 20,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 85_000,
                tokens: 1_700_000,
                percentUsed: 20,
                windowStart: "2026-08-15T10:00:00.000Z",
                windowEnd: "2026-08-15T12:00:00.000Z",
              },
            },
            {
              sourceKind: "provider",
              scopeTargetKey: `provider:${agId}`,
              accountScopeKey: "epoch-ag",
              driver: ProviderDriverKind.make("antigravity"),
              windowId: "3p-claude",
              windowKind: "weekly",
              windowLabel: "Claude / GPT",
              resetsAt: "2026-08-20T00:00:00.000Z",
              windowDurationMins: 10_080,
              usedPercent: 10,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 1_400_000,
                tokens: 14_000_000,
                percentUsed: 10,
                windowStart: "2026-08-13T00:00:00.000Z",
                windowEnd: "2026-08-15T12:00:00.000Z",
              },
            },
          ],
          ...(includeModels
            ? {
                modelEfficiencies: [
                  {
                    provider: "codex",
                    model: "gpt-5",
                    primary: {
                      scopeTargetKey: `provider:${CODEX_ID}`,
                      accountScopeKey: "epoch-1",
                      driver: ProviderDriverKind.make("codex"),
                      windowId: "primary",
                      windowKind: "session",
                      windowLabel: "5h Session",
                      windowDurationMins: 300,
                      tokenEfficiency: {
                        kind: "estimate",
                        tokensPerPercent: 1_500_000,
                        tokens: 30_000_000,
                        percentUsed: 20,
                        pureIntervals: 2,
                        totalIntervals: 2,
                        costUsd: 30,
                        costUsdPerPercent: 1.5,
                      },
                    },
                    otherWindows: [
                      {
                        scopeTargetKey: `provider:${CODEX_ID}`,
                        accountScopeKey: "epoch-1",
                        driver: ProviderDriverKind.make("codex"),
                        windowId: "secondary",
                        windowKind: "weekly",
                        windowLabel: "Weekly",
                        windowDurationMins: 10_080,
                        tokenEfficiency: {
                          kind: "estimate",
                          tokensPerPercent: 22_900_000,
                          tokens: 458_000_000,
                          percentUsed: 20,
                          pureIntervals: 1,
                          totalIntervals: 2,
                        },
                      },
                    ],
                  },
                  {
                    provider: "claude",
                    model: "claude-opus-4-6",
                    primary: {
                      scopeTargetKey: "provider:claude-main",
                      accountScopeKey: "epoch-c",
                      driver: ProviderDriverKind.make("claudeAgent"),
                      windowId: "session",
                      windowKind: "session",
                      windowLabel: "5h Session",
                      windowDurationMins: 300,
                      tokenEfficiency: { kind: "unavailable", reason: "mixed_usage" },
                    },
                    otherWindows: [],
                  },
                  {
                    provider: "antigravity",
                    model: "gemini-3-pro",
                    primary: {
                      scopeTargetKey: `provider:${agId}`,
                      accountScopeKey: "epoch-ag",
                      driver: ProviderDriverKind.make("antigravity"),
                      windowId: "gemini-pro",
                      windowKind: "session",
                      windowLabel: "Gemini",
                      windowDurationMins: 300,
                      tokenEfficiency: { kind: "unavailable", reason: "not_enough_history" },
                    },
                    otherWindows: [],
                  },
                  {
                    provider: "cursor",
                    model: "cursor-small",
                    primary: {
                      scopeTargetKey: "provider:cursor-main",
                      accountScopeKey: null,
                      driver: ProviderDriverKind.make("cursor"),
                      windowId: "autoPercentUsed",
                      windowKind: "monthly",
                      windowLabel: "Cursor",
                      windowDurationMins: null,
                      tokenEfficiency: { kind: "unavailable", reason: "no_quota_pool" },
                    },
                    otherWindows: [],
                  },
                ],
              }
            : {}),
          cycles: [],
          snapshots: [],
        });
      },
    });
    localStorage.setItem(
      "t3code:usage-page-preferences:v1",
      JSON.stringify({ metric: "tokens", windowDays: 7, comparePreset: "off" }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    await expect.element(screen.getByText("~1.8M tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("~$0.50 (Rp 9.45K)")).toBeVisible();
    await expect.element(screen.getByText("~22.9M tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("Gemini:")).toBeVisible();
    await expect.element(screen.getByText("Claude / GPT:")).toBeVisible();
    await expect.element(screen.getByText("~85K tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("~1.4M tokens / 1%")).toBeVisible();

    expect(
      mocks.quotaRequests.some(
        (call) =>
          call.input.includeSnapshots === false &&
          call.input.includeTokenEfficiency === true &&
          call.input.includeModelEfficiencies === true &&
          call.input.comparisonTimeZone === undefined &&
          typeof call.input.sinceTime === "string" &&
          typeof call.input.untilTime === "string",
      ),
    ).toBe(true);

    // Model breakdown column + provenance + unavailable reasons.
    await expect.element(screen.getByText("Tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("~1.5M tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("Mixed usage")).toBeVisible();
    await expect.element(screen.getByText("Not enough history")).toBeVisible();
    await expect.element(screen.getByText("No quota pool")).toBeVisible();

    await screen.getByRole("button", { name: "Model token efficiency details" }).first().click();
    await expect.element(page.getByText("Codex · 5h Session")).toBeVisible();
    await expect.element(page.getByText("Pure intervals: 2 / 2 (30M across 20%)")).toBeVisible();
    await expect
      .element(page.getByText(/API value in window: \$30\.00 \(Rp 567K\) · \$1 = Rp 18,900/))
      .toBeVisible();
    await expect.element(page.getByText(/Weekly:.*~22\.9M tokens \/ 1%/)).toBeVisible();

    // Hiding Antigravity isolates its multi-pool lines away while preserving Codex lines.
    await screen.getByRole("button", { name: "All providers" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Antigravity" }).click();
    await expect.element(screen.getByText("Gemini:")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Claude / GPT:")).not.toBeInTheDocument();
    await expect.element(screen.getByText("~1.8M tokens / 1%")).toBeVisible();
    expect(screen.container.textContent).not.toMatch(/Infinity|NaN|\u2014/);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("renders Period A vs Period B model efficiency comparisons in Tokens Compare mode", async () => {
    await page.viewport(1280, 800);
    const claudeMainId = ProviderInstanceId.make("claude-main");
    const claudeProvider: ServerProvider = {
      instanceId: claudeMainId,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: "2.1.0",
      status: "ready",
      auth: { status: "authenticated", email: "user@example.com" },
      checkedAt: new Date(NOW_MS).toISOString(),
      models: [],
      slashCommands: [],
      skills: [],
    };
    const cutoffMs = Date.parse("2026-08-06T00:00:00.000Z");
    using _env = setupEnvironment({
      extraProviders: [claudeProvider],
      summaryResolver: (_envId, input) => {
        const isCurrent = input.sinceDay >= "2026-08-09";
        return makeSummaryFromBuckets(input, [
          makeTokenBucket({
            day: input.sinceDay,
            provider: "codex",
            model: "gpt-5",
            totals: {
              uncachedInputTokens: isCurrent ? 3_000_000 : 2_000_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 100_000,
              reasoningTokens: 0,
            },
          }),
          makeTokenBucket({
            day: input.sinceDay,
            provider: "claude",
            model: "claude-opus-4-6",
            totals: {
              uncachedInputTokens: isCurrent ? 1_200_000 : 900_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 40_000,
              reasoningTokens: 0,
            },
          }),
        ]);
      },
      quotaResolver: (_envId, input) => {
        const sinceMs = input.sinceTime ? Date.parse(input.sinceTime) : cutoffMs;
        const isPeriodA = sinceMs >= cutoffMs;
        return AsyncResult.success<UsageQuotaHistory>({
          trackingSince: "2026-08-01T00:00:00.000Z",
          capacityStatus: "unavailable",
          generatedAt: new Date(NOW_MS).toISOString(),
          scopes: [],
          windowEfficiencies: [],
          modelEfficiencies: [
            {
              provider: "codex",
              model: "gpt-5",
              primary: {
                scopeTargetKey: `provider:${CODEX_ID}`,
                accountScopeKey: "epoch-1",
                driver: ProviderDriverKind.make("codex"),
                windowId: "primary",
                windowKind: "session",
                windowLabel: "5h Session",
                windowDurationMins: 300,
                tokenEfficiency: {
                  kind: "estimate",
                  tokensPerPercent: isPeriodA ? 1_800_000 : 1_200_000,
                  tokens: isPeriodA ? 90_000_000 : 60_000_000,
                  percentUsed: 50,
                  pureIntervals: 2,
                  totalIntervals: 2,
                },
              },
              otherWindows: [],
            },
            {
              provider: "claude",
              model: "claude-opus-4-6",
              primary: {
                scopeTargetKey: `provider:${claudeMainId}`,
                accountScopeKey: "epoch-c",
                driver: ProviderDriverKind.make("claudeAgent"),
                windowId: "session",
                windowKind: "session",
                windowLabel: "5h Session",
                windowDurationMins: 300,
                tokenEfficiency: isPeriodA
                  ? {
                      kind: "estimate",
                      tokensPerPercent: 900_000,
                      tokens: 18_000_000,
                      percentUsed: 20,
                      pureIntervals: 1,
                      totalIntervals: 1,
                    }
                  : { kind: "unavailable", reason: "mixed_usage" },
              },
              otherWindows: [],
            },
          ],
          cycles: [],
          snapshots: [],
        });
      },
    });
    localStorage.setItem(
      "t3code:usage-page-preferences:v1",
      JSON.stringify({ metric: "tokens", windowDays: 7, comparePreset: "7d" }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    await expect.element(screen.getByText("Tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("~1.8M tokens / 1%").first()).toBeVisible();
    await expect.element(screen.getByText("+0.6M tokens / 1%")).toBeVisible();
    await expect.element(screen.getByText("(+50%)")).toBeVisible();
    await expect.element(screen.getByText("Not comparable: Mixed usage")).toBeVisible();

    const modelCalls = mocks.quotaRequests.filter(
      (call) => call.input.includeModelEfficiencies === true,
    );
    const distinctBounds = new Set(
      modelCalls.map((call) => `${call.input.sinceTime ?? ""}\0${call.input.untilTime ?? ""}`),
    );
    expect(distinctBounds.size).toBeGreaterThanOrEqual(2);
    expect(screen.container.textContent).not.toMatch(/Infinity|NaN|\u2014/);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

    await page.viewport(720, 800);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("switches quota readouts and the model column header to / 100% from the usage topbar", async () => {
    await page.viewport(1280, 800);
    using _env = setupEnvironment({
      summaryResolver: (_envId, input) => makeSummaryFromBuckets(input, [makeTokenBucket({})]),
      quotaResolver: () =>
        AsyncResult.success<UsageQuotaHistory>({
          trackingSince: "2026-08-01T00:00:00.000Z",
          capacityStatus: "unavailable",
          generatedAt: new Date(NOW_MS).toISOString(),
          scopes: [],
          windowEfficiencies: [
            {
              sourceKind: "provider",
              scopeTargetKey: `provider:${CODEX_ID}`,
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("codex"),
              windowId: "primary",
              windowKind: "session",
              windowLabel: "5h Session",
              resetsAt: "2026-08-15T15:00:00.000Z",
              windowDurationMins: 300,
              usedPercent: 50,
              tokenEfficiency: {
                kind: "estimate",
                tokensPerPercent: 1_800_000,
                tokens: 90_000_000,
                percentUsed: 50,
                windowStart: "2026-08-15T10:00:00.000Z",
                windowEnd: "2026-08-15T12:00:00.000Z",
                costUsd: 85.2,
                costUsdPerPercent: 1.42,
              },
            },
          ],
          modelEfficiencies: [
            {
              provider: "codex",
              model: "gpt-5",
              primary: {
                scopeTargetKey: `provider:${CODEX_ID}`,
                accountScopeKey: "epoch-1",
                driver: ProviderDriverKind.make("codex"),
                windowId: "primary",
                windowKind: "session",
                windowLabel: "5h Session",
                windowDurationMins: 300,
                tokenEfficiency: {
                  kind: "estimate",
                  tokensPerPercent: 1_500_000,
                  tokens: 30_000_000,
                  percentUsed: 20,
                  pureIntervals: 2,
                  totalIntervals: 2,
                },
              },
              otherWindows: [],
            },
          ],
          cycles: [],
          snapshots: [],
        }),
    });
    localStorage.setItem(
      "t3code:usage-page-preferences:v1",
      JSON.stringify({ metric: "tokens", windowDays: 7, comparePreset: "off" }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
      { router: "/usage" },
    );

    await expect.element(screen.getByText("Tokens / 1%")).toBeVisible();

    await screen.getByRole("button", { name: "/ 100%" }).click();

    await expect.element(screen.getByText("Tokens / 100%")).toBeVisible();
    await expect.element(screen.getByText("~180M tokens / 100%")).toBeVisible();
    await expect.element(screen.getByText("Tokens / 1%")).not.toBeInTheDocument();
  });
});
