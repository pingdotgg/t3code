import { RegistryContext } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthProvidersManageScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageDay,
  type UsageQuotaHistory,
  type UsageQuotaHistoryInput,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { computeComparisonWindows, localDayStartMs } from "@t3tools/shared/usageCompare";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";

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
          atom = Atom.make<AsyncResult.AsyncResult<UsageQuotaHistory, unknown>>(
            AsyncResult.initial<UsageQuotaHistory>(true),
          ).pipe(Atom.keepAlive);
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

import { UsagePage } from "~/components/usage/UsagePage";

function makeSummary(window: UsageSummaryInput, buckets: readonly UsageBucket[]): UsageSummary {
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-08-15T14:30:00.000Z",
    timeZone: window.timeZone,
    sinceDay: window.sinceDay,
    untilDay: window.untilDay,
    buckets,
    sources: [
      {
        fingerprint: {
          hostId: "local-host",
          provider: "claude",
          resolvedHomePath: "/home/demo/.claude",
          volumeId: "vol-1",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      },
    ],
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 50 },
    scanDurationMs: 2,
  };
}

function makeUnpricedBucket(day: UsageDay): UsageBucket {
  return {
    day,
    provider: "claude",
    model: "claude-sonnet-4-5",
    totals: {
      uncachedInputTokens: 1_200,
      cachedInputTokens: 800,
      cacheCreationTokens: 0,
      outputTokens: 300,
      reasoningTokens: 0,
    },
    costUsd: 0,
    cacheSavingsUsd: 0,
    costSource: "unpriced",
    records: 2,
    unpricedRecords: 2,
    unpricedTokens: 2_300,
    sessions: 1,
  };
}

function makePricedBucket(day: UsageDay, costUsd: number, cacheSavingsUsd: number): UsageBucket {
  return {
    day,
    provider: "claude",
    model: "claude-sonnet-4-5",
    totals: {
      uncachedInputTokens: 1_000,
      cachedInputTokens: 2_000,
      cacheCreationTokens: 0,
      outputTokens: 400,
      reasoningTokens: 0,
    },
    costUsd,
    cacheSavingsUsd,
    costSource: "modelPriced",
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
  };
}

function configureSingleEnvironment(environmentId: EnvironmentId) {
  const serverConfig = {
    providers: [],
    usageLimitSources: [],
    settings: DEFAULT_SERVER_SETTINGS,
  };
  const presentation = {
    entry: { pinned: false, target: { label: "Desk" } },
    connection: { phase: "connected" },
    serverConfig,
  };
  appAtomRegistry.set(mocks.presentationsAtom, new Map([[environmentId, presentation]]));
  appAtomRegistry.set(
    mocks.presentationsWithProvidersAtom,
    new Map([[environmentId, presentation]]),
  );

  const sessionAtom = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
    AsyncResult.success({
      authenticated: true,
      sessionId: `session-${environmentId}`,
      role: "owner",
      scopes: [AuthDiagnosticsReadScope, AuthProvidersManageScope],
    } as unknown as AuthSessionState),
  ).pipe(Atom.keepAlive);
  mocks.sessionAtoms.set(environmentId, sessionAtom);

  const settingsAtom = Atom.make(serverConfig.settings).pipe(Atom.keepAlive);
  mocks.settingsAtoms.set(environmentId, settingsAtom);

  const configAtom = Atom.make<ServerConfig | null>(serverConfig as unknown as ServerConfig).pipe(
    Atom.keepAlive,
  );
  mocks.configAtoms.set(environmentId, configAtom);
}

function setupFrozenClock(epochMs: number) {
  localStorage.clear();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  mocks.summaryAtoms.clear();
  mocks.quotaAtoms.clear();
  mocks.summaryResolver = null;
  const RealDate = globalThis.Date;
  const FrozenDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return args.length === 0 ? new target(epochMs) : Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      return args.length === 0
        ? new RealDate(epochMs).toString()
        : Reflect.apply(target, thisArg, args);
    },
  });
  const dateStub = stubGlobal("Date", FrozenDate);
  const nowSpy = vi.spyOn(RealDate, "now").mockImplementation(() => epochMs);
  return {
    [Symbol.dispose]() {
      nowSpy.mockRestore();
      dateStub[Symbol.dispose]();
      localStorage.clear();
    },
  };
}

describe("UsagePage unpriced comparison (Chromium)", () => {
  const env1 = EnvironmentId.make("env-unpriced-1");
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  it("renders Unpriced without $0.00 coercion in Hero, Providers, Totals, and Day table when current window is unpriced", async () => {
    await page.viewport(1280, 800);
    const todayDay = "2026-08-15" as UsageDay;
    const middayMs = localDayStartMs(todayDay, browserTz) + 14.5 * 3_600_000;
    using _clock = setupFrozenClock(middayMs);
    configureSingleEnvironment(env1);

    const w7 = computeComparisonWindows(
      { preset: "7d", completedDaysOnly: false },
      middayMs,
      browserTz,
    );
    const currentKey = windowKeyOf(w7.current.input);
    const baselineKey = windowKeyOf(w7.baseline.input);
    mocks.summaryResolver = (_id, input) => {
      const key = windowKeyOf(input);
      if (key === currentKey) {
        return AsyncResult.success(makeSummary(input, [makeUnpricedBucket(w7.current.untilDay)]));
      }
      if (key === baselineKey) {
        return AsyncResult.success(
          makeSummary(input, [makePricedBucket(w7.baseline.untilDay, 12.5, 2.75)]),
        );
      }
      return AsyncResult.success(makeSummary(input, []));
    };

    localStorage.setItem(
      "t3code:usage-page-preferences:v1",
      JSON.stringify({ metric: "cost", windowDays: 7, comparePreset: "7d" }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("Partial estimate: unpriced records")).toBeVisible();
    await expect.element(screen.getByText("vs $12.50").first()).toBeVisible();
    await expect.element(screen.getByText("vs $2.75")).toBeVisible();
    await expect.element(screen.getByText("Unpriced").first()).toBeVisible();

    const chartTable = screen.getByRole("table", { name: "Daily cost comparison" });
    const chartAug15Row = chartTable.getByRole("row", { name: /Aug 15/ });
    await expect.element(chartAug15Row).toBeInTheDocument();
    expect(chartAug15Row.element().textContent).toContain("Unpriced");
    expect(chartAug15Row.element().textContent).not.toContain("$0.00");
    expect(chartTable.element().textContent).not.toContain("-$12.50 (-100%)");
    expect(
      screen.getByRole("region", { name: "Usage comparison by model" }).element().textContent,
    ).not.toContain("$0.00");

    await userEvent.click(screen.getByRole("button", { name: "Day" }));
    const timeRegion = screen.getByRole("region", { name: "Usage comparison by time" });
    const timeAug15Row = timeRegion.getByRole("row", { name: /Aug 15/ });
    await expect.element(timeAug15Row.getByText("Unpriced").first()).toBeVisible();
    expect(timeAug15Row.element().textContent).not.toContain("$0.00");
  });

  it("renders Unpriced without $0.00 coercion in Hero, Providers, Totals, and Day table when baseline window is unpriced", async () => {
    await page.viewport(1280, 800);
    const todayDay = "2026-08-15" as UsageDay;
    const middayMs = localDayStartMs(todayDay, browserTz) + 14.5 * 3_600_000;
    using _clock = setupFrozenClock(middayMs);
    configureSingleEnvironment(env1);

    const w7 = computeComparisonWindows(
      { preset: "7d", completedDaysOnly: false },
      middayMs,
      browserTz,
    );
    const currentKey = windowKeyOf(w7.current.input);
    const baselineKey = windowKeyOf(w7.baseline.input);
    mocks.summaryResolver = (_id, input) => {
      const key = windowKeyOf(input);
      if (key === currentKey) {
        return AsyncResult.success(
          makeSummary(input, [makePricedBucket(w7.current.untilDay, 18.25, 4.5)]),
        );
      }
      if (key === baselineKey) {
        return AsyncResult.success(makeSummary(input, [makeUnpricedBucket(w7.baseline.untilDay)]));
      }
      return AsyncResult.success(makeSummary(input, []));
    };

    localStorage.setItem(
      "t3code:usage-page-preferences:v1",
      JSON.stringify({ metric: "cost", windowDays: 7, comparePreset: "7d" }),
    );

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <UsagePage />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText("$18.25").first()).toBeVisible();
    await expect.element(screen.getByText("$4.50").first()).toBeVisible();
    await expect.element(screen.getByText("vs Unpriced").first()).toBeVisible();
    await expect.element(screen.getByText("Unpriced").first()).toBeVisible();

    expect(
      screen.getByRole("region", { name: "Usage comparison by model" }).element().textContent,
    ).not.toContain("$0.00");

    await userEvent.click(screen.getByRole("button", { name: "Day" }));
    const timeRegion = screen.getByRole("region", { name: "Usage comparison by time" });
    const timeAug8Row = timeRegion.getByRole("row", { name: /Aug 8/ });
    await expect.element(timeAug8Row.getByText("Unpriced").first()).toBeVisible();
    expect(timeAug8Row.element().textContent).not.toContain("$0.00");
  });
});
