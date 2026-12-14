// @effect-diagnostics nodeBuiltinImport:off
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as SqlClient from "effect/sql/SqlClient";
import * as AccountRouting from "./AccountRouting.ts";
import { verifyInitializedAutoRoute } from "./autoQuotaRetry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ApiCreditRecovery from "../provider/ApiCreditRecovery.ts";
import * as ProviderMcp from "../provider/ProviderMcp.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { assert, describe, it } from "@effect/vitest";
import { MessageId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { AutoRoutingConstraints, ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderMcpServer } from "@t3tools/contracts/providerMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  AUTH_REFRESH_FAILURE_COOLDOWN_MS,
  METER_REFUSAL_MIN_HOLD_MS,
  meterReadingShowsRoom,
} from "@t3tools/shared/usageLimits";
import {
  DEFAULT_SERVER_SETTINGS,
  type CodexCreditSpending,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";

import {
  type AccountRoutingContext,
  accountsWithRoom,
  autoLimitFailoverTarget,
  automaticAccountEligibility,
  failoverLimitedLaunch,
  nextAutoFailoverRoomAt,
  routeAccount,
  startedAutoRoute,
  threadLimitStand,
  unresolvedFallbackSelections,
  usageBlock,
} from "./AccountRouting.ts";

const nowMs = Date.parse("2026-11-03T12:00:00.000Z");
const projectId = ProjectId.make("project:routing");
const primary = ProviderInstanceId.make("claude_primary");
const second = ProviderInstanceId.make("claude_second");
const third = ProviderInstanceId.make("claude_third");

const provider = (instanceId: ProviderInstanceId, overrides: Partial<ServerProvider> = {}) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-03T11:59:00.000Z",
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["primary"],
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) satisfies ServerProvider;

const claude = ProviderDriverKind.make("claudeAgent");
const autoOpusModels = [
  {
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select" as const,
          options: [{ id: "xhigh", label: "Extra high" }],
        },
      ],
    },
  },
];
const settings = (order: ReadonlyArray<ProviderInstanceId>) => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: Object.fromEntries(
    order.map((instanceId) => [instanceId, { driver: claude }]),
  ),
  providerInstanceFailoverOrder: order,
  failoverLimitedThreads: true,
});

const opus: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };

describe("pay-per-use account priority", () => {
  const full = {
    checkedAt: "2026-11-03T11:59:00.000Z",
    windows: [
      {
        id: "seven_day",
        label: "Weekly",
        kind: "weekly" as const,
        usedPercent: 100,
        resetsAt: "2026-11-04T12:00:00.000Z",
      },
    ],
  };
  const api = (balanceState: "available" | "exhausted", cycleEnd = "2026-11-05T12:00:00.000Z") =>
    provider(primary, {
      billingKind: "payPerUse",
      auth: { status: "authenticated", type: "apiKey" },
      payPerUse: {
        balanceState,
        linkedPlanInstanceId: second,
        grantUsd: 50,
        meteringStartedAt: "2026-09-01T00:00:00.000Z",
        unpricedUsage: false,
        cycleStart: "2026-11-01T00:00:00.000Z",
        cycleEnd,
        estimatedRemainingUsd: 46.5,
        checkedAt: "2026-11-03T11:59:00.000Z",
        spendUsd: 3.5,
        spendSource: "metered",
      },
    });
  const input = (providers: ReadonlyArray<ServerProvider>) => ({
    settings: settings([primary, second, third]),
    providers,
    recordedLimits: new Map(),
    nowMs,
    projectId,
    model: opus.model,
    driver: claude,
    mcpSignInsNeeded: new Map(),
  });

  it.each([
    [
      "excludes pay-per-use accounts even beside an eligible plan",
      provider(second),
      "available",
      [second],
    ],
    [
      "never falls back to pay-per-use when plan windows are exhausted",
      provider(second, { usageLimits: full }),
      "available",
      [],
    ],
    [
      "excludes pay-per-use even ahead of extra plan credits",
      provider(second, { usageLimits: { ...full, credits: { unlimited: false, balance: "50" } } }),
      "available",
      [second],
    ],
    [
      "spent API credits stay unavailable with no reset clock",
      provider(second, { usageLimits: full }),
      "exhausted",
      [],
    ],
  ] as const)("%s", (_, plan, balance, expected) => {
    assert.deepEqual(
      accountsWithRoom(input([api(balance), plan])).map((account) => account.instanceId),
      [...expected],
    );
  });

  it("never admits a pay-per-use account to Auto, failover, fallback, or scheduled runs", () => {
    const paid = api("available", "2026-11-04T00:00:00.000Z");
    const exhaustedPlan = provider(second, { usageLimits: full });
    const signedOutPlan = provider(second, {
      status: "error",
      auth: { status: "unauthenticated" },
    });
    const ctx = input([paid, exhaustedPlan]);

    // Auto eligibility classifies pay-per-use as metered so quota-aware Auto never picks it.
    assert.deepEqual(automaticAccountEligibility(paid, ctx), { kind: "metered" });
    assert.deepEqual(accountsWithRoom({ ...ctx, funding: "verified" }), []);

    // Launch failover (including cross-provider and signed-out fallbackModelSelection) never picks pay-per-use.
    const pinnedPlan: ModelSelection = { instanceId: second, model: opus.model };
    assert.deepEqual(
      failoverLimitedLaunch({
        ...ctx,
        selection: pinnedPlan,
        settings: {
          ...ctx.settings,
          fallbackModelSelection: { instanceId: primary, model: opus.model },
        },
      }),
      { selection: pinnedPlan, failover: null },
    );
    assert.deepEqual(
      failoverLimitedLaunch({
        ...input([paid, signedOutPlan]),
        selection: pinnedPlan,
        settings: {
          ...ctx.settings,
          fallbackModelSelection: { instanceId: primary, model: opus.model },
        },
      }),
      { selection: pinnedPlan, failover: null },
    );

    // Cross-provider failover from an exhausted Codex account never lands on a pay-per-use Claude account.
    const codexDriver = ProviderDriverKind.make("codex");
    const codexId = ProviderInstanceId.make("codex_main");
    const exhaustedCodex = provider(codexId, {
      driver: codexDriver,
      usageLimits: full,
    });
    const codexSelection: ModelSelection = { instanceId: codexId, model: opus.model };
    assert.deepEqual(
      failoverLimitedLaunch({
        ...input([exhaustedCodex, paid]),
        settings: {
          ...ctx.settings,
          providerInstances: {
            [codexId]: { driver: codexDriver, enabled: true },
            [primary]: { driver: claude, enabled: true },
          },
          providerInstanceFailoverOrder: [codexId, primary],
        },
        selection: codexSelection,
      }),
      { selection: codexSelection, failover: null },
    );

    // Limit-stand alternatives never offer a pay-per-use account.
    assert.deepEqual(
      threadLimitStand({
        ...input([exhaustedCodex, paid]),
        settings: {
          ...ctx.settings,
          providerInstances: {
            [codexId]: { driver: codexDriver, enabled: true },
            [primary]: { driver: claude, enabled: true },
          },
          providerInstanceFailoverOrder: [codexId, primary],
        },
        selection: codexSelection,
      })?.alternatives,
      [],
    );

    // Scheduled-task delegate admission blocks on exhausted plans even when pay-per-use has balance.
    assert.deepEqual(
      usageBlock({
        ...ctx,
        selection: null,
        delegates: [claude],
      }),
      { driver: claude, until: "2026-11-04T12:00:00.000Z", accounts: [second] },
    );
  });

  it.effect("excludes pay-per-use accounts from quotaCandidateContext as metered", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const paid = {
        ...api("available", "2026-11-04T00:00:00.000Z"),
        auth: { status: "authenticated" as const, type: "apiKey", funding: "included" as const },
        models: autoOpusModels,
      };
      const exhaustedPlan = provider(second, {
        auth: { status: "authenticated", funding: "included" },
        models: autoOpusModels,
        usageLimits: full,
      });
      const healthyPlan = provider(third, {
        auth: { status: "authenticated", funding: "included" },
        models: autoOpusModels,
      });
      const runWith = (providers: ReadonlyArray<ServerProvider>) =>
        Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          return yield* routing.quotaCandidateContext({
            projectId,
            cwd: "/workspace",
            registered: new Set(providers.map((entry) => entry.instanceId)),
            seats: [],
          });
        }).pipe(
          Effect.provide(
            AccountRouting.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerSettings.layerTest(settings([primary, second, third])).pipe(Layer.orDie),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Effect.succeed(providers),
                    refreshUsageIfStale: () => Effect.succeed(providers),
                    autoWorkspaceModels: ({ provider }) => Effect.succeed(provider.models),
                  }),
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                  }),
                  Layer.mock(ProviderMcp.ProviderMcp)({
                    listLoaded: () => Effect.succeedNone,
                    discover: () => Effect.succeedNone,
                  }),
                ),
              ),
            ),
          ),
        );
      const paidOnly = yield* runWith([paid]);
      assert.deepEqual(paidOnly.selections, []);
      assert.isFalse(paidOnly.executableInstanceIds.has(primary));
      assert.deepEqual(paidOnly.dropped, [
        { instanceId: primary, reason: "metered", fundingSource: "snapshot", model: null },
      ]);
      assert.deepEqual(
        (yield* runWith([paid, exhaustedPlan, healthyPlan])).selections.map((s) => s.instanceId),
        [second, third],
      );
    }),
  );

  it("leaves API billing when plan capacity returns, even on an existing turn or with switching off", () => {
    const search = input([api("available"), provider(second)]);
    for (const failoverLimitedThreads of [false, true]) {
      for (const currentHoldsThinking of [false, true]) {
        assert.strictEqual(
          routeAccount({
            ...search,
            settings: { ...search.settings, failoverLimitedThreads },
            selection: { instanceId: primary, model: opus.model },
            currentInstanceId: primary,
            currentHoldsThinking,
          }).instanceId,
          second,
        );
      }
    }
  });

  const plan = (instanceId: ProviderInstanceId, resetsAt: string, usedPercent = 20) =>
    provider(instanceId, {
      usageLimits: {
        ...full,
        windows: [{ ...full.windows[0]!, usedPercent, resetsAt }],
      },
    });

  it.each([
    { history: "no saved thinking", currentHoldsThinking: false, expected: third },
    { history: "saved thinking", currentHoldsThinking: true, expected: second },
  ])(
    "gives a thread with $history the account its API-billing rank calls for",
    ({ currentHoldsThinking, expected }) => {
      const search = input([
        api("available"),
        plan(second, "2026-11-06T12:00:00.000Z"),
        plan(third, "2026-11-04T12:00:00.000Z"),
      ]);
      assert.strictEqual(
        routeAccount({
          ...search,
          // The thread names the API account but already left it for a plan account.
          selection: { instanceId: primary, model: opus.model },
          currentInstanceId: second,
          currentHoldsThinking,
        }).instanceId,
        expected,
      );
    },
  );

  it.each([true, false])(
    "keeps the plan account a selection names (API account enabled: %s)",
    (enabled) => {
      const search = input([
        { ...api("available"), enabled },
        plan(second, "2026-11-06T12:00:00.000Z"),
        plan(third, "2026-11-04T12:00:00.000Z"),
      ]);
      const selection = { instanceId: second, model: opus.model };
      for (const failoverLimitedThreads of [false, true]) {
        for (const currentInstanceId of [null, second]) {
          assert.strictEqual(
            routeAccount({
              ...search,
              settings: { ...search.settings, failoverLimitedThreads },
              selection,
              currentInstanceId,
              background: true,
            }),
            selection,
          );
        }
      }
    },
  );

  it.each([
    ["is disabled", { enabled: false }, {}],
    [
      "is off for the project",
      {},
      {
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [primary]: { enabled: false } } },
        },
      },
    ],
    [
      "may not take background work",
      {},
      {
        providerInstances: {
          [primary]: { driver: claude, allowBackground: false },
          [second]: { driver: claude },
          [third]: { driver: claude },
        },
      },
    ],
  ])("ranks plan accounts as usual when the API account %s", (_, account, overrides) => {
    // Expiry order would pick the third account. Without it, the second has more headroom.
    const search = input([
      { ...api("available"), ...account },
      plan(second, "2026-11-06T12:00:00.000Z"),
      plan(third, "2026-11-04T12:00:00.000Z", 60),
    ]);
    const context = {
      ...search,
      settings: { ...search.settings, ...overrides },
      background: true,
    };
    assert.deepEqual(
      accountsWithRoom(context).map((entry) => entry.instanceId),
      [second, third],
    );
  });

  it.effect("reads no usage to place a launch that names a plan account with switching off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      let usageReads = 0;
      const layer = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              ...settings([primary, second]),
              failoverLimitedThreads: false,
            }).pipe(Layer.orDie),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([api("available"), provider(second)]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () =>
                Effect.sync(() => {
                  usageReads += 1;
                  return new Map();
                }),
            }),
            Layer.mock(ProviderMcp.ProviderMcp)({
              listLoaded: () => Effect.succeedNone,
              discover: () => Effect.succeedNone,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        const named = { instanceId: second, model: opus.model };
        const kept = yield* routing.failoverLaunch({ selection: named, projectId });
        assert.deepEqual(kept, { selection: named, failover: null });
        assert.strictEqual(usageReads, 0);
        // Control: naming the API account still needs a reading, so the count can move.
        const moved = yield* routing.failoverLaunch({
          selection: { instanceId: primary, model: opus.model },
          projectId,
        });
        assert.strictEqual(moved.selection.instanceId, second);
        assert.strictEqual(usageReads, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it("keeps the model and options a selection names when it leaves API billing", () => {
    const catalog = (opus: string) =>
      [opus, "claude-sonnet-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select" as const,
              options: [
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra high" },
              ],
            },
          ],
        },
      }));
    const options = [{ id: "effort", value: "high" }];
    assert.deepEqual(
      routeAccount({
        ...input([
          { ...api("available"), models: catalog("claude-opus-6") },
          provider(second, { models: catalog("claude-opus-6") }),
          provider(third, { models: catalog("claude-opus-7") }),
        ]),
        selection: { instanceId: primary, model: "claude-sonnet-5-5", options },
        currentInstanceId: null,
      }),
      { instanceId: second, model: "claude-sonnet-5-5", options },
    );
  });

  it("blocks scheduled admission when every plan account is exhausted, even with available API credits", () => {
    for (const balance of ["available", "exhausted"] as const) {
      const search = input([api(balance), provider(second, { usageLimits: full })]);
      const block = usageBlock({
        ...search,
        selection: { ...opus, instanceId: second },
        delegates: [],
      });
      assert.deepEqual(block, {
        driver: claude,
        until: "2026-11-04T12:00:00.000Z",
        accounts: [second],
      });
    }
  });

  it("never returns a pay-per-use account from accountsWithRoom even when available", () => {
    const search = input([api("exhausted")]);
    assert.deepEqual(accountsWithRoom(search), []);
    assert.deepEqual(accountsWithRoom({ ...search, providers: [api("available")] }), []);
  });

  it.each([
    ["plan expires first", "2026-11-04T12:00:00.000Z", "2026-11-05T12:00:00.000Z", second],
    ["API cycle expires first", "2026-11-05T12:00:00.000Z", "2026-11-04T12:00:00.000Z", primary],
    ["equal expiry prefers plan", "2026-11-04T12:00:00.000Z", "2026-11-04T12:00:00.000Z", second],
  ] as const)("%s for an explicitly named API account", (_, planReset, cycleEnd, expected) => {
    const search = input([
      api("available", cycleEnd),
      provider(second, {
        usageLimits: {
          ...full,
          windows: [{ ...full.windows[0]!, usedPercent: 20, resetsAt: planReset }],
        },
      }),
    ]);
    assert.deepEqual(
      accountsWithRoom(search).map((account) => account.instanceId),
      [second],
    );
    for (const failoverLimitedThreads of [false, true]) {
      const selected = routeAccount({
        ...search,
        settings: { ...search.settings, failoverLimitedThreads },
        selection: { instanceId: primary, model: opus.model },
        currentInstanceId: primary,
      });
      // A named API account moves to the plan only when the plan's capacity ends first.
      assert.equal(selected.instanceId, expected);
      assert.equal(selected.model, opus.model);
    }
  });

  it("keeps an explicitly named API account when every plan account is exhausted", () => {
    const search = input([api("available"), provider(second, { usageLimits: full })]);
    const selection: ModelSelection = { instanceId: primary, model: opus.model };
    assert.deepEqual(
      routeAccount({
        ...search,
        selection,
        currentInstanceId: primary,
      }),
      selection,
    );
  });

  it("never lists pay-per-use accounts in accountsWithRoom beside multiple plans or extra credits", () => {
    const early = { ...api("available", "2026-11-04T12:00:00.000Z"), instanceId: third };
    const plan = provider(second, {
      usageLimits: { ...full, credits: { unlimited: false, balance: "50" } },
    });
    assert.deepEqual(
      accountsWithRoom(input([api("available"), plan, early])).map((account) => account.instanceId),
      [second],
    );
    assert.deepEqual(
      accountsWithRoom(input([api("exhausted"), plan, provider(third)])).map(
        (account) => account.instanceId,
      ),
      [third, second],
    );
  });
});

const THREADPAGE = "threadpage";
const signIns = (needing: ReadonlyArray<ProviderInstanceId> = []) =>
  new Map(needing.map((instanceId) => [instanceId, [THREADPAGE]]));

describe("failoverLimitedLaunch", () => {
  const pinned: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };
  const launch = (input: {
    readonly selection?: ModelSelection;
    readonly limited: ReadonlyArray<ProviderInstanceId>;
    readonly needingSignIn?: ReadonlyArray<ProviderInstanceId>;
    readonly switching?: boolean;
    readonly ownWindowFull?: boolean;
    readonly windowId?: string;
  }) =>
    failoverLimitedLaunch({
      selection: input.selection ?? pinned,
      projectId,
      mcpSignInsNeeded: signIns(input.needingSignIn),
      providers: [
        provider(
          third,
          input.ownWindowFull === true
            ? {
                usageLimits: {
                  checkedAt: "2026-11-03T11:59:00.000Z",
                  windows: [
                    {
                      id: input.windowId ?? "seven_day",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 100,
                      resetsAt: "2026-11-05T00:00:00.000Z",
                    },
                  ],
                },
              }
            : {},
        ),
        provider(second),
        provider(primary),
      ],
      settings: {
        ...settings([primary, second, third]),
        failoverLimitedThreads: input.switching ?? true,
      },
      recordedLimits: new Map(
        input.limited.map((id) => [id, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]]),
      ),
      nowMs,
    });
  const launchOn = (input: Parameters<typeof launch>[0]) => launch(input).selection.instanceId;

  it.each([
    ["moves off a limited account to the highest with room", [third], primary],
    ["skips other limited accounts", [third, primary], second],
    ["stays on its account while it has room", [primary], third],
    ["stays put when every account is limited", [primary, second, third], third],
  ] as const)("%s", (_, limited, expected) => {
    assert.equal(launchOn({ limited }), expected);
  });

  it.each([
    ["moves off an account that must sign in again to one that need not", [third], [], primary],
    [
      "leaves a limited account for the first with its sign-ins in place",
      [third],
      [primary],
      second,
    ],
    ["stays when every account must sign in again", [], [primary, second, third], third],
  ] as const)("%s", (_, limited, needingSignIn, expected) => {
    assert.equal(launchOn({ limited, needingSignIn }), expected);
  });

  it("says why it moved", () => {
    assert.deepEqual(launch({ limited: [third] }).failover, { reason: "usageLimit" });
    assert.deepEqual(launch({ limited: [], needingSignIn: [third] }).failover, {
      reason: "mcpSignIn",
      mcpServers: [THREADPAGE],
    });
    assert.isNull(launch({ limited: [] }).failover);
  });

  it("treats a used-up usage window as a limit", () => {
    assert.equal(launchOn({ limited: [], ownWindowFull: true }), primary);
    assert.equal(
      launchOn({
        limited: [],
        ownWindowFull: true,
        windowId: "seven_day_opus",
        selection: { ...pinned, model: "primary" },
      }),
      primary,
    );
  });

  it("leaves the account alone while account switching is off, and leaves Auto to its routing", () => {
    assert.equal(launchOn({ limited: [third], switching: false }), third);
    assert.equal(
      launchOn({ selection: { ...pinned, quotaAwareAuto: true }, limited: [third] }),
      third,
    );
    assert.equal(launchOn({ limited: [], needingSignIn: [third], switching: false }), third);
  });

  it.each([
    { type: "amazonBedrock" },
    { type: "gcp" },
    { type: "chatgpt", funding: "metered" },
  ] as const)("keeps $type out of named subscription failover", (auth) => {
    const codex = ProviderDriverKind.make("codex");
    const model = { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null };
    const context = {
      projectId,
      mcpSignInsNeeded: signIns(),
      providers: [
        provider(third, { driver: codex, models: [model] }),
        provider(primary, {
          driver: codex,
          models: [model],
          auth: { status: "authenticated", ...auth },
        }),
        provider(second, { driver: codex, models: [model] }),
      ],
      settings: {
        ...settings([primary, second, third]),
        providerInstances: Object.fromEntries(
          [primary, second, third].map((instanceId) => [instanceId, { driver: codex }]),
        ),
      },
      recordedLimits: new Map([
        [third, [{ resetAt: "2026-11-03T13:00:00Z", refusedAt: "2026-11-03T11:00:00Z" }]],
      ]),
      nowMs,
    };

    assert.deepEqual(
      failoverLimitedLaunch({ ...context, selection: { instanceId: third, model: model.slug } }),
      { selection: { instanceId: second, model: model.slug }, failover: { reason: "usageLimit" } },
    );
    const explicit = { instanceId: primary, model: model.slug };
    assert.deepEqual(failoverLimitedLaunch({ ...context, selection: explicit }), {
      selection: explicit,
      failover: null,
    });
  });
});

it.effect.each([
  { id: "5h", model: "claude-opus-5-5", resetsAt: undefined, limited: true, accountWide: true },
  {
    id: "5h",
    model: "claude-opus-5-5",
    resetsAt: "2099-01-01T00:00:00.000Z",
    limited: true,
    accountWide: true,
  },
  {
    id: "seven_day_opus",
    model: "claude-opus-5-5",
    resetsAt: undefined,
    limited: true,
    accountWide: false,
  },
  {
    id: "seven_day_opus",
    model: "primary",
    resetsAt: undefined,
    limited: true,
    accountWide: false,
  },
  {
    id: "seven_day_opus",
    model: "claude-sonnet-5-5",
    resetsAt: undefined,
    limited: false,
    accountWide: false,
  },
  {
    id: "5h",
    model: "claude-opus-5-5",
    resetsAt: undefined,
    limited: false,
    accountWide: false,
    // Five hours after the check that saw the window used up.
    at: "2026-11-08T05:00:00Z",
  },
])(
  "launchLimit and capabilities availability respect $id for $model (reset $resetsAt, limited $limited)",
  ({ id, model, resetsAt, limited, accountWide, ...row }) =>
    Effect.gen(function* () {
      // An hour after the check, so the hold must not move with the clock.
      yield* TestClock.setTime(Date.parse("at" in row ? row.at : "2026-11-08T01:00:00Z"));
      const routing = yield* AccountRouting.AccountRouting;
      const expected = {
        instanceId: primary,
        limitedUntil: resetsAt ?? "2026-11-08T05:00:00.000Z",
      };
      assert.deepEqual(
        yield* routing.launchLimit({
          projectId,

          selection: { instanceId: primary, model },
        }),
        limited ? expected : null,
      );
      assert.deepEqual(
        [...(yield* routing.limits()).accounts],
        accountWide ? [[primary, resetsAt ?? "2026-11-08T05:00:00.000Z"]] : [],
      );
    }).pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(primary, {
                    usageLimits: {
                      checkedAt: "2026-11-08T00:00:00Z",
                      windows: [
                        {
                          id,
                          kind: "session",
                          label: id,
                          usedPercent: 100,
                          ...(resetsAt === undefined ? {} : { resetsAt }),
                        },
                      ],
                    },
                  }),
                ]),
              }),
            ),
          ),
        ),
      ),
    ),
);

describe("limits from usage meters without a prior runtime refusal (AB#10467)", () => {
  const checkedAt = "2026-12-06T00:00:00.000Z";
  const nowIso = "2026-12-06T00:05:00.000Z";
  const weeklyReset = "2026-12-07T04:00:00.000Z";
  const sessionReset = "2026-12-06T04:00:00.000Z";
  const expiredReset = "2026-12-05T23:59:00.000Z";
  const antigravityId = ProviderInstanceId.make("antigravity_meter");
  const codexId = ProviderInstanceId.make("codex_meter");
  const antigravityModels = [
    {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      isCustom: false,
      capabilities: null,
    },
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: null,
    },
  ];

  it.effect.each([
    {
      name: "exhausted weekly meter marks account limited with its reset time",
      account: provider(primary, {
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "seven_day",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 100,
              resetsAt: weeklyReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [[primary, weeklyReset]] as ReadonlyArray<
        readonly [ProviderInstanceId, string | null]
      >,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "non-exhausted 90% weekly meter stays runnable",
      account: provider(primary, {
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "seven_day",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 90,
              resetsAt: weeklyReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "expired 100% reset window stays runnable",
      account: provider(primary, {
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "seven_day",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 100,
              resetsAt: expiredReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "missing usage limits stays runnable",
      account: provider(primary),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "empty windows without usageAllowed denial stays runnable",
      account: provider(codexId, {
        driver: ProviderDriverKind.make("codex"),
        usageLimits: { checkedAt, windows: [] },
      }),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "codex usageAllowed=false with missing meters marks account limited without limitedUntil",
      account: provider(codexId, {
        driver: ProviderDriverKind.make("codex"),
        usageLimits: { checkedAt, usageAllowed: false, windows: [] },
      }),
      expectedAccounts: [[codexId, null]] as ReadonlyArray<
        readonly [ProviderInstanceId, string | null]
      >,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "claude extra usage with usageAllowed=false and missing meters stays runnable",
      account: provider(primary, {
        usageLimits: {
          checkedAt,
          usageAllowed: false,
          credits: { unlimited: true },
          windows: [],
        },
      }),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "codex usageAllowed=false with only expired windows stays runnable",
      account: provider(codexId, {
        driver: ProviderDriverKind.make("codex"),
        usageLimits: {
          checkedAt,
          usageAllowed: false,
          windows: [
            {
              id: "secondary",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 100,
              resetsAt: expiredReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "multi-window session + weekly both at 100% reports the later weekly reset",
      account: provider(primary, {
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "five_hour",
              kind: "session" as const,
              label: "Session",
              usedPercent: 100,
              resetsAt: sessionReset,
              windowDurationMins: 300,
            },
            {
              id: "seven_day",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 100,
              resetsAt: weeklyReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [[primary, weeklyReset]] as ReadonlyArray<
        readonly [ProviderInstanceId, string | null]
      >,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "multi-window antigravity with every pool exhausted marks account limited until earliest pool reset",
      account: provider(antigravityId, {
        driver: ProviderDriverKind.make("antigravity"),
        models: antigravityModels,
        usageLimits: {
          checkedAt,
          source: "antigravity-acp",
          windows: [
            {
              id: "gemini-weekly",
              kind: "weekly" as const,
              scope: "gemini-default" as const,
              label: "Gemini · Weekly",
              usedPercent: 100,
              resetsAt: weeklyReset,
              windowDurationMins: 10_080,
            },
            {
              id: "3p-5h",
              kind: "session" as const,
              scope: "third-party" as const,
              label: "Claude & GPT · 5-hour",
              usedPercent: 0,
              windowDurationMins: 300,
            },
            {
              id: "3p-weekly",
              kind: "weekly" as const,
              scope: "third-party" as const,
              label: "Claude & GPT · Weekly",
              usedPercent: 100,
              resetsAt: sessionReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [[antigravityId, sessionReset]] as ReadonlyArray<
        readonly [ProviderInstanceId, string | null]
      >,
      expectedLimitedModels: [] as ReadonlyArray<string>,
    },
    {
      name: "multi-window antigravity with one pool at 90% stays runnable and limits only the exhausted pool models",
      account: provider(antigravityId, {
        driver: ProviderDriverKind.make("antigravity"),
        models: antigravityModels,
        usageLimits: {
          checkedAt,
          source: "antigravity-acp",
          windows: [
            {
              id: "gemini-weekly",
              kind: "weekly" as const,
              scope: "gemini-default" as const,
              label: "Gemini · Weekly",
              usedPercent: 90,
              resetsAt: weeklyReset,
              windowDurationMins: 10_080,
            },
            {
              id: "3p-weekly",
              kind: "weekly" as const,
              scope: "third-party" as const,
              label: "Claude & GPT · Weekly",
              usedPercent: 100,
              resetsAt: sessionReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: ["claude-opus-5-5"],
    },
    {
      name: "multi-window antigravity with one exhausted pool expired stays runnable and limits only the live pool",
      account: provider(antigravityId, {
        driver: ProviderDriverKind.make("antigravity"),
        models: antigravityModels,
        usageLimits: {
          checkedAt,
          source: "antigravity-acp",
          windows: [
            {
              id: "gemini-weekly",
              kind: "weekly" as const,
              scope: "gemini-default" as const,
              label: "Gemini · Weekly",
              usedPercent: 100,
              resetsAt: expiredReset,
              windowDurationMins: 10_080,
            },
            {
              id: "3p-weekly",
              kind: "weekly" as const,
              scope: "third-party" as const,
              label: "Claude & GPT · Weekly",
              usedPercent: 100,
              resetsAt: sessionReset,
              windowDurationMins: 10_080,
            },
          ],
        },
      }),
      expectedAccounts: [] as ReadonlyArray<readonly [ProviderInstanceId, string | null]>,
      expectedLimitedModels: ["claude-opus-5-5"],
    },
  ])("$name", ({ account, expectedAccounts, expectedLimitedModels }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(nowIso));
      const routing = yield* AccountRouting.AccountRouting;
      const limits = yield* routing.limits();
      assert.deepEqual([...limits.accounts], expectedAccounts);
      assert.deepEqual([...(limits.models.get(account.instanceId) ?? [])], expectedLimitedModels);
    }).pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([account]),
              }),
            ),
          ),
        ),
      ),
    ),
  );
});

it.effect.each([
  {
    name: "ChatGPT's app cap is tried again an hour after the refusal",
    refusal: { resetAt: "2026-11-18T08:00:00.000Z", appCap: true as const },
    at: "2026-11-08T00:30:00Z",
    until: "2026-11-08T01:00:00.000Z",
    estimated: true,
    hold: {
      heldUntil: "2026-11-08T01:00:00.000Z",
      estimated: true as const,
      appCap: true as const,
    },
  },
  {
    name: "ChatGPT's app cap holds no longer than the hour once the hour has passed",
    refusal: { resetAt: "2026-11-18T08:00:00.000Z", appCap: true as const },
    at: "2026-11-08T01:30:00Z",
    until: undefined,
    estimated: false,
    hold: { appCap: true as const },
  },
  {
    name: "a plan limit with a read reset holds until it",
    refusal: { resetAt: "2026-11-08T03:00:00.000Z" },
    at: "2026-11-08T01:30:00Z",
    until: "2026-11-08T03:00:00.000Z",
    estimated: false,
    hold: { heldUntil: "2026-11-08T03:00:00.000Z" },
  },
  {
    name: "a plan limit with no reset holds on T3's guess",
    refusal: { resetAt: null },
    at: "2026-11-08T01:30:00Z",
    until: "2026-11-08T05:00:00.000Z",
    estimated: true,
    hold: { heldUntil: "2026-11-08T05:00:00.000Z", estimated: true as const },
  },
  {
    name: "a used-up usage window holds the account by itself, so it lists no hold",
    refusal: { resetAt: null },
    at: "2026-11-08T01:30:00Z",
    usedPercent: 100,
    until: "2026-11-18T08:00:00.000Z",
    estimated: false,
    hold: undefined,
  },
])("limits and holds mark the end of a held account as read or estimated: $name", (row) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(row.at));
    const routing = yield* AccountRouting.AccountRouting;
    const limits = yield* routing.limits();
    assert.deepEqual([...limits.accounts], row.until === undefined ? [] : [[primary, row.until]]);
    assert.deepEqual([...limits.estimated], row.estimated ? [primary] : []);
    assert.deepEqual(
      yield* routing.holds,
      row.hold === undefined ? [] : [{ instanceId: primary, ...row.hold }],
    );
  }).pipe(
    Effect.provide(
      AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderMcp.ProviderMcp)({}),
            ServerSettings.layerTest(),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () =>
                Effect.succeed(
                  new Map([[primary, [{ refusedAt: "2026-11-08T00:00:00.000Z", ...row.refusal }]]]),
                ),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider(primary, {
                  usageLimits: {
                    checkedAt: "2026-11-08T00:00:00Z",
                    windows: [
                      {
                        id: "secondary",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: "usedPercent" in row ? row.usedPercent : 27,
                        resetsAt: "2026-11-18T08:00:00.000Z",
                        windowDurationMins: 10080,
                      },
                    ],
                  },
                }),
              ]),
            }),
          ),
        ),
      ),
    ),
  ),
);

describe("usageHolds and retryAccount for disabled and consolidated API-credit accounts", () => {
  const creditAt = "2026-12-09T16:00:00.000Z";
  const exhaustedCredit = (
    instanceId: ProviderInstanceId,
    overrides: Partial<NonNullable<ServerProvider["payPerUse"]>> = {},
  ): NonNullable<ServerProvider["payPerUse"]> => ({
    linkedPlanInstanceId: instanceId,
    grantUsd: 200,
    cycleStart: "2026-11-26T00:00:00.000Z",
    cycleEnd: "2026-12-26T00:00:00.000Z",
    balanceState: "exhausted",
    checkedAt: "2026-12-09T12:55:00.000Z",
    exhaustedAt: "2026-12-09T12:55:00.000Z",
    reason: "Anthropic API credit is exhausted: Credit balance is too low.",
    spendUsd: 0,
    estimatedRemainingUsd: 180,
    spendSource: "metered",
    meteringStartedAt: "2026-11-28T00:00:00.000Z",
    unpricedUsage: false,
    enabled: true,
    ...overrides,
  });
  const weeklyLimits = (usedPercent: number, resetsAt: string) => ({
    checkedAt: creditAt,
    usageAllowed: usedPercent < 100,
    windows: [
      {
        id: "seven_day",
        kind: "weekly" as const,
        label: "Weekly",
        usedPercent,
        resetsAt,
        windowDurationMins: 10080,
      },
    ],
  });

  const holdsFor = (
    providers: ReadonlyArray<ServerProvider>,
    refusals: ReadonlyMap<
      ProviderInstanceId,
      ReadonlyArray<ProjectionStore.RecordedUsageLimit>
    > = new Map(),
  ) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(creditAt));
      const routing = yield* AccountRouting.AccountRouting;
      return yield* routing.holds;
    }).pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(refusals),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
            ),
          ),
        ),
      ),
    );

  it.effect("omits disabled, unavailable, and signed-out accounts even when refusals exist", () =>
    Effect.gen(function* () {
      const refusals = new Map<
        ProviderInstanceId,
        ReadonlyArray<ProjectionStore.RecordedUsageLimit>
      >([
        [primary, [{ refusedAt: "2026-12-09T10:00:00.000Z", resetAt: "2026-12-11T00:00:00.000Z" }]],
        [second, [{ refusedAt: "2026-12-09T10:00:00.000Z", resetAt: "2026-12-12T01:00:00.000Z" }]],
        [third, [{ refusedAt: "2026-12-09T10:00:00.000Z", resetAt: "2026-12-12T03:00:00.000Z" }]],
      ]);
      const holds = yield* holdsFor(
        [
          provider(primary, { enabled: false }),
          provider(second, { availability: "unavailable", status: "error" }),
          provider(third, { auth: { status: "unauthenticated" }, status: "error" }),
        ],
        refusals,
      );
      assert.deepEqual(holds, []);
    }),
  );

  it.effect(
    "omits consolidated API-credit holds while the account has plan room or an earlier plan blocks Check API credit",
    () =>
      Effect.gen(function* () {
        const holds = yield* holdsFor([
          // Plan has 90% room (resets 12/16), API credit exhausted (expires 12/11): not blocked.
          provider(primary, {
            usageLimits: weeklyLimits(10, "2026-12-16T10:00:00.000Z"),
            payPerUse: exhaustedCredit(primary, { cycleEnd: "2026-12-11T00:00:00.000Z" }),
          }),
          // Plan is 100% (resets 12/12), API credit exhausted (expires 12/26), but primary's plan expires 12/16 <= 12/26.
          provider(second, {
            usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
            payPerUse: exhaustedCredit(second, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
          }),
        ]);
        assert.deepEqual(holds, []);
      }),
  );

  it.effect(
    "lists a consolidated API-credit hold only when the plan is exhausted, not grant-stopped, and next in expiry order",
    () =>
      Effect.gen(function* () {
        const holds = yield* holdsFor([
          // Exhausted plan + exhausted API credit (not grant-stopped) + no earlier plan -> checkable hold.
          provider(primary, {
            usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
            payPerUse: exhaustedCredit(primary, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
          }),
          // Exhausted plan + grant-stopped API credit -> Check API credit would refuse -> no hold.
          provider(second, {
            usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
            payPerUse: exhaustedCredit(second, {
              cycleEnd: "2026-12-26T00:00:00.000Z",
              grantStopped: true,
            }),
          }),
        ]);
        assert.deepEqual(holds, [{ instanceId: primary, apiCredit: true }]);
      }),
  );

  it.effect(
    "surfaces a consolidated account's plan refusal instead of apiCredit and releases it without running Check API credit",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(creditAt));
        const checks = yield* Ref.make<Array<ProviderInstanceId>>([]);
        const lifts = yield* Ref.make<Array<ProviderInstanceId>>([]);
        const refusals = new Map<
          ProviderInstanceId,
          ReadonlyArray<ProjectionStore.RecordedUsageLimit>
        >([
          [
            primary,
            [{ refusedAt: "2026-12-09T15:00:00.000Z", resetAt: "2026-12-09T20:00:00.000Z" }],
          ],
          [
            second,
            [{ refusedAt: "2026-12-09T15:00:00.000Z", resetAt: "2026-12-09T20:00:00.000Z" }],
          ],
        ]);
        const providers = [
          provider(primary, {
            usageLimits: weeklyLimits(30, "2026-12-16T10:00:00.000Z"),
            payPerUse: exhaustedCredit(primary, { cycleEnd: "2026-12-11T00:00:00.000Z" }),
          }),
          provider(second, {
            usageLimits: weeklyLimits(30, "2026-12-16T10:00:00.000Z"),
            payPerUse: exhaustedCredit(second, {
              cycleEnd: "2026-12-11T00:00:00.000Z",
              enabled: false,
            }),
          }),
          provider(third, {
            usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
            payPerUse: exhaustedCredit(third, { cycleEnd: "2026-12-11T00:00:00.000Z" }),
          }),
        ];
        const layer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(),
              Layer.mock(ApiCreditRecovery.ApiCreditRecovery)({
                check: (instanceId) => Ref.update(checks, (list) => [...list, instanceId]),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(refusals),
                liftUsageLimitHolds: (instanceId) =>
                  Ref.update(lifts, (list) => [...list, instanceId]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          assert.deepEqual(yield* routing.holds, [
            { instanceId: primary, heldUntil: "2026-12-09T20:00:00.000Z" },
            { instanceId: second, heldUntil: "2026-12-09T20:00:00.000Z" },
            { instanceId: third, apiCredit: true },
          ]);
          // Releasing plan refusals lifts them without calling ApiCreditRecovery.check or claiming apiCreditChecked.
          const primaryRetry = yield* routing.retryAccount(primary);
          const secondRetry = yield* routing.retryAccount(second);
          assert.isUndefined(primaryRetry.apiCreditChecked);
          assert.isUndefined(secondRetry.apiCreditChecked);
          assert.deepEqual(yield* Ref.get(checks), []);
          assert.deepEqual(yield* Ref.get(lifts), [primary, second]);
          // Retrying a plan-exhausted consolidated account with enabled exhausted API credits runs the credit check.
          const thirdRetry = yield* routing.retryAccount(third);
          assert.strictEqual(thirdRetry.apiCreditChecked, true);
          assert.deepEqual(yield* Ref.get(checks), [third]);
          assert.deepEqual(yield* Ref.get(lifts), [primary, second, third]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "matches usageLimitDetail in both directions across plan, API-credit, and refusal combinations",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(creditAt));
        const availableCredit = (
          instanceId: ProviderInstanceId,
          overrides: Partial<NonNullable<ServerProvider["payPerUse"]>> = {},
        ) =>
          exhaustedCredit(instanceId, {
            balanceState: "available",
            exhaustedAt: undefined,
            reason: undefined,
            ...overrides,
          });
        const planRefusal: ProjectionStore.RecordedUsageLimit = {
          refusedAt: "2026-12-09T15:00:00.000Z",
          resetAt: "2026-12-09T20:00:00.000Z",
        };
        const apiRefusal: ProjectionStore.RecordedUsageLimit = {
          refusedAt: "2026-12-09T15:00:00.000Z",
          resetAt: "2026-12-09T18:00:00.000Z",
          apiCredit: true,
        };
        const modelRefusal: ProjectionStore.RecordedUsageLimit = {
          refusedAt: "2026-12-09T15:00:00.000Z",
          resetAt: "2026-12-09T20:00:00.000Z",
          modelScope: "opus",
        };

        type MatrixCase = {
          readonly label: string;
          readonly providers: ReadonlyArray<ServerProvider>;
          readonly refusals?: ReadonlyMap<
            ProviderInstanceId,
            ReadonlyArray<ProjectionStore.RecordedUsageLimit>
          >;
          readonly expectedHolds: ReadonlyArray<
            | { readonly instanceId: ProviderInstanceId; readonly apiCredit: true }
            | { readonly instanceId: ProviderInstanceId; readonly heldUntil: string }
          >;
          /** Expected ApiCreditRecovery.check calls when retrying primary (omitted: do not retry). */
          readonly retryChecks?: ReadonlyArray<ProviderInstanceId>;
        };

        const cases: ReadonlyArray<MatrixCase> = [
          {
            label:
              "available API credit with live api_credit_rate_limited refusal holds on refusal",
            providers: [
              provider(primary, {
                usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
                payPerUse: availableCredit(primary, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
              }),
            ],
            refusals: new Map([[primary, [apiRefusal]]]),
            expectedHolds: [{ instanceId: primary, heldUntil: "2026-12-09T18:00:00.000Z" }],
            retryChecks: [],
          },
          {
            label: "available API credit ignores account-wide plan refusal (routing admits it)",
            providers: [
              provider(primary, {
                usageLimits: weeklyLimits(25, "2026-12-16T10:00:00.000Z"),
                payPerUse: availableCredit(primary, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
              }),
            ],
            refusals: new Map([[primary, [planRefusal]]]),
            expectedHolds: [],
          },
          {
            label: "consolidated with room and stale apiCredit refusal has no hold",
            providers: [
              provider(primary, {
                usageLimits: weeklyLimits(25, "2026-12-16T10:00:00.000Z"),
                payPerUse: exhaustedCredit(primary, { cycleEnd: "2026-12-11T00:00:00.000Z" }),
              }),
            ],
            refusals: new Map([[primary, [apiRefusal]]]),
            expectedHolds: [],
          },
          {
            label: "consolidated with exhausted plan and extra usage balance has no hold",
            providers: [
              provider(primary, {
                usageLimits: {
                  ...weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
                  credits: { balance: "50", currency: "USD", unlimited: false },
                },
                payPerUse: exhaustedCredit(primary, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
              }),
            ],
            expectedHolds: [],
          },
          {
            label:
              "checkable apiCredit hold with stale model-scoped refusal still runs Check API credit on first retry",
            providers: [
              provider(primary, {
                usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
                payPerUse: exhaustedCredit(primary, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
              }),
            ],
            refusals: new Map([[primary, [modelRefusal]]]),
            expectedHolds: [{ instanceId: primary, apiCredit: true }],
            retryChecks: [primary],
          },
          {
            label: "legacy pay-per-use blocked by earlier-expiring peer plan has no hold",
            providers: [
              provider(primary, {
                billingKind: "payPerUse",
                auth: { status: "authenticated", type: "apiKey" },
                payPerUse: exhaustedCredit(primary, {
                  linkedPlanInstanceId: second,
                  cycleEnd: "2026-12-26T00:00:00.000Z",
                }),
              }),
              provider(second, {
                usageLimits: weeklyLimits(40, "2026-12-16T10:00:00.000Z"),
              }),
            ],
            expectedHolds: [],
          },
          {
            label: "legacy pay-per-use whose linked plan is disabled or missing has no hold",
            providers: [
              provider(primary, {
                billingKind: "payPerUse",
                auth: { status: "authenticated", type: "apiKey" },
                payPerUse: exhaustedCredit(primary, {
                  linkedPlanInstanceId: second,
                  cycleEnd: "2026-12-26T00:00:00.000Z",
                }),
              }),
              provider(second, {
                enabled: false,
                usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
              }),
            ],
            expectedHolds: [],
          },
          {
            label: "uninstalled or unknown-auth account with exhausted API credit has no hold",
            providers: [
              provider(primary, {
                installed: false,
                usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
                payPerUse: exhaustedCredit(primary, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
              }),
              provider(second, {
                auth: { status: "unknown" },
                usageLimits: weeklyLimits(100, "2026-12-12T14:00:00.000Z"),
                payPerUse: exhaustedCredit(second, { cycleEnd: "2026-12-26T00:00:00.000Z" }),
              }),
            ],
            expectedHolds: [],
          },
        ];

        for (const scenario of cases) {
          const checks = yield* Ref.make<Array<ProviderInstanceId>>([]);
          const layer = AccountRouting.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderMcp.ProviderMcp)({}),
                ServerSettings.layerTest(),
                Layer.mock(ApiCreditRecovery.ApiCreditRecovery)({
                  check: (instanceId) => Ref.update(checks, (list) => [...list, instanceId]),
                }),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getUsageLimitedProviderInstances: () =>
                    Effect.succeed(scenario.refusals ?? new Map()),
                  liftUsageLimitHolds: () => Effect.void,
                }),
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed(scenario.providers),
                }),
              ),
            ),
          );
          const { holds, limits } = yield* Effect.gen(function* () {
            const routing = yield* AccountRouting.AccountRouting;
            const currentHolds = yield* routing.holds;
            const currentLimits = yield* routing.limits();
            if (scenario.retryChecks !== undefined) {
              yield* routing.retryAccount(primary);
            }
            return { holds: currentHolds, limits: currentLimits };
          }).pipe(Effect.provide(layer));
          assert.deepEqual(holds, scenario.expectedHolds, scenario.label);
          // Every non-appCap hold must correspond to an account that routing currently limits.
          for (const hold of holds) {
            if (!hold.appCap) {
              assert.isTrue(limits.accounts.has(hold.instanceId), scenario.label);
            }
          }
          // Every account routing admits must never appear in holds.
          for (const entry of scenario.providers) {
            if (!limits.accounts.has(entry.instanceId)) {
              assert.isFalse(
                holds.some((hold) => hold.instanceId === entry.instanceId && !hold.appCap),
                scenario.label,
              );
            }
          }
          if (scenario.retryChecks !== undefined) {
            assert.deepEqual(yield* Ref.get(checks), scenario.retryChecks, scenario.label);
          }
        }
      }),
  );

  it.effect(
    "preserves two-way parity between holds and limits across all generated billing, credit, peer-plan, and refusal states",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(creditAt));
        const planRefusal: ProjectionStore.RecordedUsageLimit = {
          refusedAt: "2026-12-09T15:00:00.000Z",
          resetAt: "2026-12-09T20:00:00.000Z",
        };
        const apiRefusal: ProjectionStore.RecordedUsageLimit = {
          refusedAt: "2026-12-09T15:00:00.000Z",
          resetAt: "2026-12-09T18:00:00.000Z",
          apiCredit: true,
        };
        for (const billingKind of ["plan", "payPerUse"] as const) {
          for (const planUsedPercent of [25, 100] as const) {
            for (const creditState of [
              "none",
              "available",
              "exhausted",
              "grantStopped",
              "disabled",
            ] as const) {
              if (billingKind === "payPerUse" && creditState === "none") continue;
              for (const peerPlanEarlier of [false, true] as const) {
                for (const refusalKind of ["none", "plan", "apiCredit"] as const) {
                  const payPerUse =
                    creditState === "none"
                      ? undefined
                      : exhaustedCredit(billingKind === "payPerUse" ? second : primary, {
                          cycleEnd: "2026-12-26T00:00:00.000Z",
                          balanceState: creditState === "available" ? "available" : "exhausted",
                          ...(creditState === "available"
                            ? { exhaustedAt: undefined, reason: undefined }
                            : {}),
                          ...(creditState === "grantStopped"
                            ? { grantStopped: true as const }
                            : {}),
                          enabled: creditState !== "disabled",
                        });
                  const mainAccount = provider(primary, {
                    ...(billingKind === "payPerUse"
                      ? {
                          billingKind: "payPerUse",
                          auth: { status: "authenticated", type: "apiKey" },
                        }
                      : { usageLimits: weeklyLimits(planUsedPercent, "2026-12-12T14:00:00.000Z") }),
                    ...(payPerUse === undefined ? {} : { payPerUse }),
                  });
                  const peerAccount = provider(second, {
                    usageLimits: weeklyLimits(
                      peerPlanEarlier ? 40 : 100,
                      peerPlanEarlier ? "2026-12-16T10:00:00.000Z" : "2026-12-12T14:00:00.000Z",
                    ),
                  });
                  const refusals =
                    refusalKind === "none"
                      ? new Map<
                          ProviderInstanceId,
                          ReadonlyArray<ProjectionStore.RecordedUsageLimit>
                        >()
                      : new Map<
                          ProviderInstanceId,
                          ReadonlyArray<ProjectionStore.RecordedUsageLimit>
                        >([[primary, [refusalKind === "plan" ? planRefusal : apiRefusal]]]);
                  const layer = AccountRouting.layer.pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        Layer.mock(ProviderMcp.ProviderMcp)({}),
                        ServerSettings.layerTest(),
                        Layer.mock(ProjectionStore.ProjectionStoreV2)({
                          getUsageLimitedProviderInstances: () => Effect.succeed(refusals),
                        }),
                        Layer.mock(ProviderRegistry.ProviderRegistry)({
                          getProviders: Effect.succeed([mainAccount, peerAccount]),
                        }),
                      ),
                    ),
                  );
                  const { holds, limits } = yield* Effect.gen(function* () {
                    const routing = yield* AccountRouting.AccountRouting;
                    return {
                      holds: yield* routing.holds,
                      limits: yield* routing.limits(),
                    };
                  }).pipe(Effect.provide(layer));
                  const label = JSON.stringify({
                    billingKind,
                    planUsedPercent,
                    creditState,
                    peerPlanEarlier,
                    refusalKind,
                  });
                  const primaryHold = holds.find((hold) => hold.instanceId === primary);
                  const primaryLimited = limits.accounts.has(primary);
                  if (primaryHold !== undefined) {
                    assert.isTrue(primaryLimited, `hold without limit: ${label}`);
                  }
                  const expectedKind: "none" | "apiRefusal" | "planRefusal" | "apiCredit" =
                    billingKind === "payPerUse"
                      ? creditState === "exhausted" && !peerPlanEarlier
                        ? "apiCredit"
                        : "none"
                      : creditState === "available"
                        ? refusalKind === "apiCredit"
                          ? "apiRefusal"
                          : "none"
                        : planUsedPercent < 100
                          ? refusalKind === "plan"
                            ? "planRefusal"
                            : "none"
                          : creditState === "exhausted" && !peerPlanEarlier
                            ? "apiCredit"
                            : "none";
                  assert.deepEqual(
                    primaryHold,
                    expectedKind === "none"
                      ? undefined
                      : expectedKind === "apiCredit"
                        ? { instanceId: primary, apiCredit: true }
                        : {
                            instanceId: primary,
                            heldUntil:
                              expectedKind === "apiRefusal"
                                ? "2026-12-09T18:00:00.000Z"
                                : "2026-12-09T20:00:00.000Z",
                          },
                    label,
                  );
                }
              }
            }
          }
        }
      }),
  );
});

it.effect.each([
  { name: "no reporting holds named launches", minutes: 1, limited: true },
  { name: "no reporting recovers at five hours", minutes: 300, limited: false },
  { name: "unavailable reporting recovers", minutes: 301, limited: false, unavailable: true },
  { name: "fresh room does not lift the hold", minutes: 1, limited: true, durations: [10_080, 60] },
  { name: "shortest window ends the hold", minutes: 60, limited: false, durations: [10_080, 60] },
  { name: "a weekly window holds five hours", minutes: 299, limited: true, durations: [10_080] },
  { name: "a weekly window ends at five hours", minutes: 300, limited: false, durations: [10_080] },
])("$name", (row) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs + row.minutes * 60_000);
    const current = provider(
      primary,
      "durations" in row || "unavailable" in row
        ? {
            usageLimits: {
              checkedAt: "2026-11-03T12:00:30Z",
              windows:
                "durations" in row
                  ? row.durations!.map((windowDurationMins) => ({
                      id: String(windowDurationMins),
                      kind: "session" as const,
                      label: "Session",
                      usedPercent: 10,
                      windowDurationMins,
                    }))
                  : [],
              ...("unavailable" in row ? { unavailable: { reason: "unsupported" as const } } : {}),
            },
          }
        : {},
    );
    const recordedLimits = new Map([
      [primary, [{ resetAt: null, refusedAt: "2026-11-03T12:00:00Z" }]],
    ]);
    const routing = yield* AccountRouting.AccountRouting.pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(recordedLimits),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([current]),
              }),
            ),
          ),
        ),
      ),
    );
    assert.deepEqual(
      yield* routing.launchLimit({
        projectId,
        selection: { instanceId: primary, model: "primary" },
      }),
      row.limited
        ? {
            instanceId: primary,
            limitedUntil: DateTime.formatIso(
              DateTime.makeUnsafe(nowMs + Math.min(300, ...(row.durations ?? [])) * 60_000),
            ),
          }
        : null,
    );
    assert.equal(
      AccountRouting.modelWithRoom(current, {
        settings: settings([primary]),
        providers: [current],
        recordedLimits,
        nowMs: nowMs + row.minutes * 60_000,
        projectId,
        model: "primary",
      }),
      row.limited ? null : "claude-opus-5-5",
    );
  }),
);

describe("model-scoped refusals", () => {
  const refusedAt = "2026-11-03T11:59:00Z";
  const scopeWindow = (id: string, checkedAt: string, usedPercent: number) => ({
    usageLimits: {
      checkedAt,
      windows: [{ id, kind: "weekly" as const, label: id, usedPercent }],
    },
  });
  const scopedProvider = (overrides: Partial<ServerProvider> = {}) =>
    provider(primary, {
      models: [
        ...provider(primary).models,
        { slug: "claude-opus-4-8", name: "Opus 4.8", isCustom: false, capabilities: null },
        { slug: "claude-sonnet-5-5", name: "Sonnet", isCustom: false, capabilities: null },
      ],
      ...overrides,
    });
  const roomFor = (
    refusal: Partial<ProjectionStore.RecordedUsageLimit>,
    overrides: Partial<ServerProvider> = {},
  ) => {
    const current = scopedProvider(overrides);
    const context = {
      settings: settings([primary]),
      providers: [current],
      projectId,
      nowMs,
      recordedLimits: new Map([
        [primary, [{ resetAt: null, refusedAt, modelScope: "opus", ...refusal }]],
      ]),
    };
    return ["primary", "claude-opus-4-8", "claude-sonnet-5-5"].map((model) =>
      AccountRouting.modelWithRoom(current, { ...context, model }),
    );
  };
  const held = [null, null, "claude-sonnet-5-5"];

  it.each([
    ["a later run of another model keeps it", "claude-sonnet-5-5", false],
    ["a later run in its scope lifts it", "claude-opus-4-8", true],
    ["a later run by alias lifts it", "primary", true],
  ] as const)("%s", (_, model, lifts) => {
    assert.equal(AccountRouting.runLiftsScope([scopedProvider()])(primary, "opus", model), lifts);
  });

  it.each([
    ["holds every model of its scope and no other", {}, {}, held],
    [
      // A partial update can refresh `checkedAt` while this bar is stale, so it proves nothing.
      "a newer check with room in its window keeps it",
      {},
      scopeWindow("seven_day_opus", "2026-11-03T12:00:00Z", 40),
      held,
    ],
    [
      "an older check with room keeps it",
      {},
      scopeWindow("seven_day_opus", "2026-11-03T11:58:00Z", 40),
      held,
    ],
    [
      "a newer check with room in another window keeps it",
      {},
      scopeWindow("seven_day_sonnet", "2026-11-03T12:00:00Z", 40),
      held,
    ],
  ] as const)("%s", (_, refusal, overrides, expected) => {
    assert.deepEqual(roomFor(refusal, overrides), expected);
  });
});

describe("failoverLimitedLaunch with a signed-out account", () => {
  const codex = ProviderInstanceId.make("codex");
  const pinned: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };
  const launch = (input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly fallback?: ModelSelection | null;
  }) =>
    failoverLimitedLaunch({
      selection: pinned,
      projectId,
      providers: input.providers,
      settings: {
        ...settings([primary, second, third]),
        fallbackModelSelection: input.fallback ?? null,
      },
      mcpSignInsNeeded: signIns(),
      recordedLimits: new Map(),
      nowMs,
    }).selection;
  const signedOut = provider(third, { status: "error", auth: { status: "unauthenticated" } });

  it("starts on the first other account of its driver that can run", () => {
    assert.equal(
      launch({ providers: [signedOut, provider(second), provider(primary)] }).instanceId,
      primary,
    );
  });

  it("skips another signed-out account", () => {
    const providers = [
      signedOut,
      provider(second),
      provider(primary, { status: "error", auth: { status: "unauthenticated" } }),
    ];
    assert.equal(launch({ providers }).instanceId, second);
  });

  it("uses the fallback model when no account of its driver can run", () => {
    const codexModel = {
      slug: "gpt-5.5",
      name: "GPT 5.5",
      isCustom: false,
      capabilities: null,
    };
    const providers = [
      signedOut,
      provider(second, { auth: { status: "unauthenticated" }, status: "error" }),
      provider(codex, { driver: ProviderDriverKind.make("codex"), models: [codexModel] }),
    ];
    assert.deepEqual(launch({ providers, fallback: { instanceId: codex, model: "gpt-5.5" } }), {
      instanceId: codex,
      model: "gpt-5.5",
    });
    // Without a fallback the launch stays where it is, so the sign-in shows on the account.
    assert.equal(launch({ providers }).instanceId, third);
  });

  it("does not hand a usage-limited account to the fallback", () => {
    assert.equal(
      failoverLimitedLaunch({
        selection: pinned,
        projectId,
        providers: [provider(third), provider(codex, { driver: ProviderDriverKind.make("codex") })],
        settings: {
          ...settings([primary, second, third]),
          fallbackModelSelection: { instanceId: codex, model: "gpt-5.5" },
        },
        mcpSignInsNeeded: signIns(),
        recordedLimits: new Map([[third, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]]]),
        nowMs,
      }).selection.instanceId,
      third,
    );
  });
});

describe("codexSignInChanges", () => {
  const codexAccount = (config: Record<string, unknown>, codexHome?: string) => ({
    driver: ProviderDriverKind.make("codex"),
    config,
    ...(codexHome === undefined
      ? {}
      : { environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }] }),
  });

  it.each([
    {
      name: "a move from CodeShip's ChatGPT sign-in to Codex's own login",
      before: { codex_work: codexAccount({ setupMode: "managed" }) },
      after: { codex_work: codexAccount({ setupMode: "existing" }) },
      changed: ["codex_work"],
    },
    {
      name: "the built-in account taking a private login it had no settings for",
      before: {},
      after: { codex: codexAccount({ privateLogin: true }) },
      changed: ["codex"],
    },
    {
      name: "another login home",
      before: { codex: codexAccount({ homePath: "/a" }) },
      after: { codex: codexAccount({ homePath: " /b " }) },
      changed: ["codex"],
    },
    {
      name: "another CODEX_HOME in the account's environment",
      before: { codex: codexAccount({}, "/a") },
      after: { codex: codexAccount({}, "/b") },
      changed: ["codex"],
    },
    {
      name: "a later CODEX_HOME in another case, which Windows reads",
      platform: "win32" as const,
      before: { codex: codexAccount({}, "/a") },
      after: {
        codex: {
          ...codexAccount({}, "/a"),
          environment: [
            { name: "CODEX_HOME", value: "/a", sensitive: false },
            { name: "codex_home", value: "/b", sensitive: false },
          ],
        },
      },
      changed: ["codex"],
    },
    {
      name: "no other spelling of CODEX_HOME, which Linux does not read",
      before: { codex: codexAccount({}, "/a") },
      after: {
        codex: {
          ...codexAccount({}, "/a"),
          environment: [
            { name: "CODEX_HOME", value: "/a", sensitive: false },
            { name: "codex_home", value: "/b", sensitive: false },
          ],
        },
      },
      changed: [],
    },
    {
      name: "no CODEX_HOME that a later one overrides",
      platform: "win32" as const,
      before: {
        codex: {
          ...codexAccount({}),
          environment: [
            { name: "codex_home", value: "/a", sensitive: false },
            { name: "CODEX_HOME", value: "/c", sensitive: false },
          ],
        },
      },
      after: {
        codex: {
          ...codexAccount({}),
          environment: [
            { name: "codex_home", value: "/b", sensitive: false },
            { name: "CODEX_HOME", value: "/c", sensitive: false },
          ],
        },
      },
      changed: [],
    },
    {
      name: "no setting that keeps the login, even on its first save",
      before: {},
      after: { codex: codexAccount({ launchArgs: "--verbose", setupMode: "existing" }) },
      changed: [],
    },
    {
      name: "no other provider's home",
      before: {
        claudeAgent: { driver: ProviderDriverKind.make("claudeAgent"), config: { homePath: "/a" } },
      },
      after: {
        claudeAgent: { driver: ProviderDriverKind.make("claudeAgent"), config: { homePath: "/b" } },
      },
      changed: [],
    },
  ])("lists $name", ({ before, after, changed, platform }) => {
    assert.deepEqual(
      AccountRouting.codexSignInChanges(before, after, platform ?? "linux"),
      changed,
    );
  });
});

describe("releasing a held account", () => {
  const codex = ProviderInstanceId.make("codex");
  const settingsWith = (config: Record<string, unknown>): ServerSettingsValue => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [codex]: { driver: ProviderDriverKind.make("codex"), config } },
  });
  const routingLayer = (
    changes: Queue.Queue<ServerSettingsValue>,
    lifted: Queue.Queue<ProviderInstanceId>,
  ) =>
    AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderMcp.ProviderMcp)({}),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(settingsWith({ setupMode: "managed" })),
            subscribeChanges: Effect.succeed(Stream.fromQueue(changes)),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            liftUsageLimitHolds: (instanceId) =>
              Queue.offer(lifted, instanceId).pipe(Effect.asVoid),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(codex, { driver: ProviderDriverKind.make("codex") }),
            ]),
          }),
        ),
      ),
    );

  it.effect("only when this machine has the account", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettingsValue>();
      const lifted = yield* Queue.unbounded<ProviderInstanceId>();
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        const missing = yield* routing
          .retryAccount(ProviderInstanceId.make("codex_gone"))
          .pipe(Effect.flip);
        assert.instanceOf(missing, AccountRouting.UnknownAccountError);
        yield* routing.retryAccount(codex);
        assert.equal(yield* Queue.take(lifted), codex);
      }).pipe(Effect.provide(routingLayer(changes, lifted)));
    }),
  );

  it.effect("each time its sign-in moves to another login, and back", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettingsValue>();
      const lifted = yield* Queue.unbounded<ProviderInstanceId>();
      yield* Effect.gen(function* () {
        yield* AccountRouting.AccountRouting;
        yield* Queue.offerAll(changes, [
          settingsWith({ setupMode: "existing" }),
          settingsWith({ setupMode: "managed" }),
        ]);
        assert.deepEqual([yield* Queue.take(lifted), yield* Queue.take(lifted)], [codex, codex]);
      }).pipe(Effect.provide(routingLayer(changes, lifted)));
    }),
  );

  it.effect(
    "lifts a Claude subscription hold without running API credit recovery when attached API credits are errored or paused",
    () =>
      Effect.gen(function* () {
        for (const payPerUsePatch of [
          {
            enabled: true,
            configurationError: "Unlock 1Password, then refresh to read the API credits key.",
          },
          { enabled: false },
        ] as const) {
          const changes = yield* Queue.unbounded<ServerSettingsValue>();
          const lifted = yield* Queue.unbounded<ProviderInstanceId>();
          const claudePlan = ProviderInstanceId.make("claudeAgent");
          const claudeSettings: ServerSettingsValue = {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [claudePlan]: { driver: ProviderDriverKind.make("claudeAgent"), config: {} },
            },
          };
          const snapshot = provider(claudePlan, {
            payPerUse: {
              linkedPlanInstanceId: claudePlan,
              grantUsd: 200,
              cycleStart: "2026-11-26T00:00:00.000Z",
              cycleEnd: "2026-12-26T00:00:00.000Z",
              balanceState: "exhausted",
              checkedAt: "2026-12-09T11:00:00.000Z",
              spendUsd: null,
              estimatedRemainingUsd: null,
              spendSource: "metered",
              meteringStartedAt: "2026-11-26T00:00:00.000Z",
              unpricedUsage: true,
              ...payPerUsePatch,
            },
          });
          // No ApiCreditRecovery layer is provided: retryAccount would fail if it tried to run it.
          yield* Effect.gen(function* () {
            const routing = yield* AccountRouting.AccountRouting;
            yield* routing.retryAccount(claudePlan);
            assert.equal(yield* Queue.take(lifted), claudePlan);
          }).pipe(
            Effect.provide(
              AccountRouting.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.mock(ProviderMcp.ProviderMcp)({}),
                    Layer.mock(ServerSettings.ServerSettingsService)({
                      getSettings: Effect.succeed(claudeSettings),
                      subscribeChanges: Effect.succeed(Stream.fromQueue(changes)),
                    }),
                    Layer.mock(ProjectionStore.ProjectionStoreV2)({
                      liftUsageLimitHolds: (instanceId) =>
                        Queue.offer(lifted, instanceId).pipe(Effect.asVoid),
                    }),
                    Layer.mock(ProviderRegistry.ProviderRegistry)({
                      getProviders: Effect.succeed([snapshot]),
                    }),
                  ),
                ),
              ),
            ),
          );
        }
      }),
  );
});

describe("cross-provider launch routing", () => {
  const codex = ProviderDriverKind.make("codex");
  const muse = ProviderDriverKind.make("muse");
  const codexMain = ProviderInstanceId.make("codex_main");
  const codexSpare = ProviderInstanceId.make("codex_spare");
  const museMain = ProviderInstanceId.make("muse_main");
  const named = { instanceId: primary, model: opus.model };
  const codexPick = { instanceId: codexMain, model: "gpt-explicit" };
  const musePick = { instanceId: museMain, model: "muse-explicit" };
  const claudeReset = "2026-11-05T00:00:00.000Z";
  const codexReset = "2026-11-04T00:00:00.000Z";
  const fallbackProvider = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    models: ReadonlyArray<string>,
    resetsAt: string,
  ) =>
    provider(instanceId, {
      driver,
      models: models.map((slug) => ({ ...provider(primary).models[0]!, slug, aliases: [] })),
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20, resetsAt }],
      },
    });

  const input = (limited: ReadonlyArray<ProviderInstanceId> = [primary, second]) => ({
    selection: named,
    projectId,
    nowMs,
    scheduled: true,
    mcpSignInsNeeded: signIns(),
    providers: [
      provider(primary),
      provider(second),
      fallbackProvider(codexMain, codex, [DEFAULT_MODEL, codexPick.model], claudeReset),
      fallbackProvider(codexSpare, codex, [DEFAULT_MODEL, codexPick.model], codexReset),
      fallbackProvider(museMain, muse, [musePick.model], claudeReset),
    ],
    settings: {
      ...settings([primary, second, codexMain, codexSpare, museMain]),
      providerInstances: {
        ...settings([primary, second]).providerInstances,
        [codexMain]: { driver: codex, enabled: true },
        [codexSpare]: { driver: codex, enabled: true },
        [museMain]: { driver: muse, enabled: true },
      },
    },
    recordedLimits: new Map(
      limited.map((id) => [
        id,
        [
          {
            resetAt: id === codexSpare ? codexReset : claudeReset,
            refusedAt: "2026-11-03T11:00:00Z",
          },
        ],
      ]),
    ),
  });

  it.each([
    {
      name: "takes the first configured alternative",
      alternatives: [musePick, codexPick],
      expected: musePick,
    },
    {
      name: "moves on when the first alternative is limited",
      alternatives: [musePick, codexPick],
      limited: [primary, second, museMain],
      expected: codexPick,
    },
    {
      name: "passes over a disabled alternative",
      alternatives: [musePick, codexPick],
      disabled: museMain,
      expected: codexPick,
    },
    {
      name: "tries the named alternative's model on another account with room",
      alternatives: [codexPick, musePick],
      limited: [primary, second, codexMain],
      expected: { ...codexPick, instanceId: codexSpare },
    },
    {
      name: "uses the other provider's default model without a configured alternative",
      alternatives: [],
      expected: { instanceId: codexSpare, model: DEFAULT_MODEL },
    },
  ])("$name and admits the scheduled run", ({ alternatives, limited, disabled, expected }) => {
    const base = input(limited);
    const context = {
      ...base,
      settings: {
        ...base.settings,
        projectSettingsOverrides:
          disabled === undefined
            ? {}
            : { [projectId]: { providerInstances: { [disabled]: { enabled: false } } } },
      },
      fallbackModelSelections: alternatives,
    };
    assert.include(failoverLimitedLaunch(context).selection, expected);
    const unresolved = { ...named, quotaAwareAuto: true };
    assert.deepEqual(failoverLimitedLaunch({ ...context, selection: unresolved }), {
      selection: unresolved,
      failover: null,
    });
    assert.isNull(usageBlock({ ...context, delegates: [] }));
  });

  it("reports the earliest return of room across providers", () => {
    assert.include(
      usageBlock({
        ...input([primary, second, codexMain, codexSpare, museMain]),
        delegates: [],
      }),
      { driver: codex, until: codexReset },
    );
  });

  it("keeps all limited accounts in the wait when they advertise different model IDs", () => {
    const base = input([primary, second, codexMain, codexSpare, museMain]);
    const block = usageBlock({
      ...base,
      selection: { ...named, model: "primary" },
      providers: base.providers.map((account) =>
        account.instanceId === second
          ? {
              ...account,
              models: account.models.map((model) => ({ ...model, slug: "other-opus-id" })),
            }
          : account,
      ),
      delegates: [],
    });
    assert.includeMembers([...(block?.accounts ?? [])], [primary, second]);
  });

  it("fails over a launch to Antigravity's top Auto profile when Claude and Codex are exhausted, even if antigravity-default aliases an exhausted third-party model", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agMain = ProviderInstanceId.make("antigravity_main");
    const agSpare = ProviderInstanceId.make("antigravity_spare");
    const neonReset = "2026-11-04T06:00:00.000Z";
    const thirdPartyReset = "2026-11-04T12:00:00.000Z";
    const thinkingXhigh = {
      optionDescriptors: [
        {
          id: "thinking_level",
          label: "Thinking",
          type: "select" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ],
    };
    const agModels = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["antigravity-default"],
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        aliases: [],
        isDefault: false,
        isCustom: false,
        capabilities: thinkingXhigh,
      },
    ];
    const agAccount = (
      id: ProviderInstanceId,
      geminiUsed: number,
      thirdPartyUsed: number,
    ): ServerProvider =>
      provider(id, {
        driver: antigravity,
        models: agModels,
        usageLimits: {
          checkedAt: "2026-11-03T11:59:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini",
              usedPercent: geminiUsed,
              resetsAt: neonReset,
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "Third-party",
              usedPercent: thirdPartyUsed,
              resetsAt: thirdPartyReset,
            },
          ],
        },
      });
    const base = input([primary, second, codexMain, codexSpare, museMain]);
    const makeContext = (agProviders: ReadonlyArray<ServerProvider>) => ({
      ...base,
      scheduled: false,
      providers: [...base.providers, ...agProviders],
      settings: {
        ...base.settings,
        providerInstanceFailoverOrder: [
          primary,
          second,
          codexMain,
          codexSpare,
          museMain,
          agMain,
          agSpare,
        ],
        providerInstances: {
          ...base.settings.providerInstances,
          [agMain]: { driver: antigravity, enabled: true },
          [agSpare]: { driver: antigravity, enabled: true },
        },
      },
    });

    // Main Antigravity account has 3P exhausted (and aliased by antigravity-default) but Gemini free.
    const geminiContext = makeContext([agAccount(agMain, 10, 100), agAccount(agSpare, 20, 0)]);
    const geminiRoute = failoverLimitedLaunch(geminiContext);
    assert.deepEqual(geminiRoute.failover, {
      reason: "usageLimit",
      crossProviderFrom: primary,
    });
    assert.include(geminiRoute.selection, {
      instanceId: agMain,
      model: "gemini-4-neon",
    });
    assert.deepEqual(geminiRoute.selection.options, [{ id: "thinking_level", value: "xhigh" }]);
    assert.isNull(usageBlock({ ...geminiContext, delegates: [] }));

    // When Gemini is exhausted on all Antigravity accounts, falls back to rank-2 Claude Opus 3P.
    const thirdPartyContext = makeContext([
      agAccount(agMain, 100, 100),
      agAccount(agSpare, 100, 5),
    ]);
    const thirdPartyRoute = failoverLimitedLaunch(thirdPartyContext);
    assert.deepEqual(thirdPartyRoute.failover, {
      reason: "usageLimit",
      crossProviderFrom: primary,
    });
    assert.include(thirdPartyRoute.selection, {
      instanceId: agSpare,
      model: "claude-opus-5-5",
    });
    assert.isNull(usageBlock({ ...thirdPartyContext, delegates: [] }));

    // When both Gemini and 3P pools are exhausted on every Antigravity account, reports the earliest reset.
    const allExhaustedContext = makeContext([
      agAccount(agMain, 100, 100),
      agAccount(agSpare, 100, 100),
    ]);
    assert.isNull(failoverLimitedLaunch(allExhaustedContext).failover);
    const block = usageBlock({ ...allExhaustedContext, delegates: [] });
    assert.isNotNull(block);
    assert.equal(block.until, codexReset);
    assert.equal(
      block.accounts.filter((id) => id === agMain).length,
      1,
      "antigravity accounts should not be duplicated across profile ranks",
    );
  });

  it("resolves a saved fallback whose named account is disabled, removed, or signed out to another eligible account of the same provider and translates legacy thinking_level to thought_level (AB#10747)", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agDisabled = ProviderInstanceId.make("antigravity");
    const agSignedOut = ProviderInstanceId.make("antigravity_signed_out");
    const agRemoved = ProviderInstanceId.make("antigravity_removed");
    const agAkucheri = ProviderInstanceId.make("antigravity_akucheri");
    const agAsd = ProviderInstanceId.make("antigravity_asd");
    const neonReset = "2026-11-04T06:00:00.000Z";
    const thirdPartyReset = "2026-11-04T12:00:00.000Z";
    const thoughtLevelXhigh = {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ],
    };
    const agModels = [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["antigravity-default"],
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        aliases: [],
        isDefault: false,
        isCustom: false,
        capabilities: thoughtLevelXhigh,
      },
    ];
    const agAccount = (
      id: ProviderInstanceId,
      overrides: Partial<ServerProvider> & {
        readonly geminiUsed?: number;
        readonly tpUsed?: number;
      },
    ): ServerProvider =>
      provider(id, {
        driver: antigravity,
        models: agModels,
        usageLimits: {
          checkedAt: "2026-11-03T11:59:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini · 5-hour",
              scope: "gemini-default",
              usedPercent: overrides.geminiUsed ?? 35,
              resetsAt: neonReset,
            },
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude & GPT · Weekly",
              scope: "third-party",
              usedPercent: overrides.tpUsed ?? 100,
              resetsAt: thirdPartyReset,
            },
          ],
        },
        ...overrides,
      });

    const base = input([primary, second, codexMain, codexSpare, museMain]);
    for (const staleId of [agDisabled, agSignedOut, agRemoved]) {
      const savedFallback: ModelSelection = {
        instanceId: staleId,
        model: "gemini-4-neon",
        options: [{ id: "thinking_level", value: "xhigh" }],
      };
      const context = {
        ...base,
        providers: [
          ...base.providers,
          agAccount(agDisabled, { enabled: false }),
          agAccount(agSignedOut, { auth: { status: "unauthenticated" } }),
          agAccount(agAkucheri, { geminiUsed: 40, tpUsed: 100 }),
          agAccount(agAsd, { geminiUsed: 30, tpUsed: 100 }),
        ],
        settings: {
          ...base.settings,
          providerInstanceFailoverOrder: [
            primary,
            second,
            codexMain,
            codexSpare,
            museMain,
            agAsd,
            agAkucheri,
          ],
          providerInstances: {
            ...base.settings.providerInstances,
            [agDisabled]: { driver: antigravity, enabled: false },
            [agSignedOut]: { driver: antigravity, enabled: true },
            [agAkucheri]: { driver: antigravity, enabled: true },
            [agAsd]: { driver: antigravity, enabled: true },
          },
        },
        fallbackModelSelections: [savedFallback],
      };

      const route = failoverLimitedLaunch(context);
      assert.deepEqual(route.failover, {
        reason: "usageLimit",
        crossProviderFrom: primary,
      });
      assert.include(route.selection, {
        instanceId: agAsd,
        model: "gemini-4-neon",
      });
      assert.deepEqual(route.selection.options, [{ id: "thought_level", value: "xhigh" }]);
      assert.isNull(usageBlock({ ...context, delegates: [] }));
      assert.deepEqual(unresolvedFallbackSelections(context), []);
    }
  });

  it("reports saved fallbacks that resolve to no eligible account with their exact reason (AB#10747)", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const grok = ProviderDriverKind.make("grok");
    const agDisabled = ProviderInstanceId.make("antigravity");
    const agAkucheri = ProviderInstanceId.make("antigravity_akucheri");
    const grokId = ProviderInstanceId.make("grok");
    const missingId = ProviderInstanceId.make("removed_unknown");
    const base = input([]);
    const context = {
      ...base,
      providers: [
        ...base.providers,
        provider(agDisabled, { driver: antigravity, enabled: false, models: [] }),
        provider(agAkucheri, {
          driver: antigravity,
          models: [{ ...provider(primary).models[0]!, slug: "gemini-4-neon", aliases: [] }],
        }),
        provider(grokId, {
          driver: grok,
          models: [{ ...provider(primary).models[0]!, slug: "grok-build", aliases: [] }],
        }),
      ],
      settings: {
        ...base.settings,
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [museMain]: { enabled: false } } },
        },
        providerInstances: {
          ...base.settings.providerInstances,
          [agDisabled]: { driver: antigravity, enabled: false },
          [agAkucheri]: { driver: antigravity, enabled: true },
          [grokId]: { driver: grok, enabled: true },
        },
      },
      fallbackModelSelections: [
        // Resolves via driver to agAkucheri (no warning).
        { instanceId: agDisabled, model: "gemini-4-neon" },
        // Driver has eligible account agAkucheri, but none offers gemini-4-argon.
        { instanceId: agDisabled, model: "gemini-4-argon" },
        // Only muse account is disabled in this project.
        { instanceId: museMain, model: musePick.model },
        // Grok is enabled but does not report usage limits for automatic failover.
        { instanceId: grokId, model: "grok-build" },
        // Completely unknown removed account with no matching provider driver.
        { instanceId: missingId, model: "mystery-model" },
      ],
    };

    assert.deepEqual(unresolvedFallbackSelections(context), [
      {
        instanceId: agDisabled,
        driver: antigravity,
        model: "gemini-4-argon",
        reason: "model_unavailable",
      },
      {
        instanceId: museMain,
        driver: muse,
        model: musePick.model,
        reason: "no_eligible_account",
      },
      {
        instanceId: grokId,
        driver: grok,
        model: "grok-build",
        reason: "unsupported_driver",
      },
      {
        instanceId: missingId,
        model: "mystery-model",
        reason: "account_not_found",
      },
    ]);
  });

  it("resolves settings.fallbackModelSelection to another eligible account of the same provider when its named account is disabled", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agDisabled = ProviderInstanceId.make("antigravity");
    const agAkucheri = ProviderInstanceId.make("antigravity_akucheri");
    const base = input([]);
    const route = failoverLimitedLaunch({
      ...base,
      providers: [
        provider(primary, { auth: { status: "unauthenticated" } }),
        provider(agDisabled, { driver: antigravity, enabled: false, models: [] }),
        provider(agAkucheri, {
          driver: antigravity,
          models: [
            {
              slug: "gemini-4-neon",
              name: "Gemini 4 Neon",
              aliases: [],
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "thought_level",
                    label: "Thinking Level",
                    type: "select",
                    options: [{ id: "xhigh", label: "Extra high" }],
                  },
                ],
              },
            },
          ],
        }),
      ],
      settings: {
        ...base.settings,
        providerInstances: {
          [primary]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
          [agDisabled]: { driver: antigravity, enabled: false },
          [agAkucheri]: { driver: antigravity, enabled: true },
        },
        fallbackModelSelection: {
          instanceId: agDisabled,
          model: "gemini-4-neon",
          options: [{ id: "thinking_level", value: "xhigh" }],
        },
      },
    });
    assert.deepEqual(route.failover, { reason: "signedOut" });
    assert.deepEqual(route.selection, {
      instanceId: agAkucheri,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    });
  });

  it("translates legacy thinking_level to thought_level when a saved fallback names an enabled Antigravity account", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agDefault = ProviderInstanceId.make("antigravity");
    const thoughtLevelCaps = {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ],
    };
    const agProvider = provider(agDefault, {
      driver: antigravity,
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          aliases: [],
          isCustom: false,
          capabilities: thoughtLevelCaps,
        },
        {
          slug: "gemini-4-hydrogen",
          name: "Gemini 4 Hydrogen",
          aliases: [],
          isCustom: false,
          capabilities: thoughtLevelCaps,
        },
      ],
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            scope: "gemini-default",
            usedPercent: 10,
            resetsAt: "2026-11-04T06:00:00.000Z",
          },
        ],
      },
    });
    const base = input([primary, second, codexMain, codexSpare, museMain]);
    const sharedSettings = {
      ...base.settings,
      providerInstances: {
        ...base.settings.providerInstances,
        [agDefault]: { driver: antigravity, enabled: true },
      },
    };
    for (const [model, level] of [
      ["gemini-4-neon", "high"],
      ["gemini-4-hydrogen", "medium"],
    ] as const) {
      const route = failoverLimitedLaunch({
        ...base,
        providers: [...base.providers, agProvider],
        settings: sharedSettings,
        fallbackModelSelections: [
          {
            instanceId: agDefault,
            model,
            options: [{ id: "thinking_level", value: level }],
          },
        ],
      });
      assert.deepEqual(route.failover, { reason: "usageLimit", crossProviderFrom: primary });
      assert.deepEqual(route.selection, {
        instanceId: agDefault,
        model,
        options: [{ id: "thought_level", value: level }],
      });
    }

    const signedOutRoute = failoverLimitedLaunch({
      ...base,
      providers: [provider(primary, { auth: { status: "unauthenticated" } }), agProvider],
      settings: {
        ...sharedSettings,
        fallbackModelSelection: {
          instanceId: agDefault,
          model: "gemini-4-neon",
          options: [{ id: "thinking_level", value: "high" }],
        },
      },
    });
    assert.deepEqual(signedOutRoute.failover, { reason: "signedOut" });
    assert.deepEqual(signedOutRoute.selection, {
      instanceId: agDefault,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    });
  });
});

describe("a thread whose provider has no account with room", () => {
  const codex = ProviderDriverKind.make("codex");
  const codexMain = ProviderInstanceId.make("codex_main");
  const codexSpare = ProviderInstanceId.make("codex_spare");
  const codexModel = "gpt-main";
  const mainReset = "2026-11-29T19:31:00.000Z";
  const spareReset = "2026-11-28T08:59:00.000Z";
  const claudeReset = "2026-11-30T00:00:00.000Z";
  const codexAccount = (instanceId: ProviderInstanceId) =>
    provider(instanceId, {
      driver: codex,
      models: [{ ...provider(primary).models[0]!, slug: codexModel, aliases: [] }],
    });
  const onCodex: ModelSelection = { instanceId: codexMain, model: codexModel };
  const input = (
    limited: ReadonlyArray<readonly [ProviderInstanceId, string]>,
    overrides: { readonly switching?: boolean } = {},
  ) => ({
    selection: onCodex,
    projectId,
    nowMs,
    providers: [
      codexAccount(codexMain),
      codexAccount(codexSpare),
      provider(primary, { displayName: "akucheri" }),
      provider(second),
    ],
    settings: {
      ...settings([codexMain, codexSpare, primary, second]),
      failoverLimitedThreads: overrides.switching ?? true,
      providerInstances: {
        [codexMain]: { driver: codex, enabled: true },
        [codexSpare]: { driver: codex, enabled: true },
        [primary]: { driver: claude, enabled: true },
        [second]: { driver: claude, enabled: true },
      },
    },
    recordedLimits: new Map(
      limited.map(([id, resetAt]) => [id, [{ resetAt, refusedAt: "2026-11-03T11:00:00Z" }]]),
    ),
  });
  const codexOut = [
    [codexMain, mainReset],
    [codexSpare, spareReset],
  ] as const;

  it("reports the earliest known reset of an eligible continuation account", () => {
    const request = {
      ...input(codexOut),
      delegates: [],
      scheduled: true,
      continuation: { currentInstanceId: codexMain },
    };
    assert.equal(usageBlock(request)?.until, spareReset);

    const unknownReset = {
      ...request,
      providers: request.providers.map((account) => ({
        ...account,
        usageLimits: {
          checkedAt: "2026-11-03T11:59:00Z",
          usageAllowed: false,
          windows: [],
        },
      })),
      recordedLimits: new Map(),
    };
    assert.isNull(usageBlock(unknownReset));
  });

  describe("threadLimitStand", () => {
    const stand = (
      limited: ReadonlyArray<readonly [ProviderInstanceId, string]>,
      overrides: Parameters<typeof input>[1] = {},
    ) => threadLimitStand(input(limited, overrides));

    it("offers the other provider's account with room to a pinned chat", () => {
      assert.deepEqual(stand(codexOut), {
        driver: codex,
        until: spareReset,
        alternatives: [
          { instanceId: primary, driver: claude, model: "claude-opus-5-5" },
          { instanceId: second, driver: claude, model: "claude-opus-5-5" },
        ],
      });
    });

    it("waits on the chat's own account while account switching is off", () => {
      assert.deepEqual(stand(codexOut, { switching: false })?.until, mainReset);
    });

    it("names the earliest reset and offers nothing when no account anywhere has room", () => {
      const earlierClaudeReset = "2026-11-27T12:00:00.000Z";
      const limited = [...codexOut, [primary, earlierClaudeReset], [second, claudeReset]] as const;
      assert.deepEqual(stand(limited), {
        driver: codex,
        until: spareReset,
        alternatives: [],
      });
      assert.equal(stand(limited, { switching: false })?.until, mainReset);
    });

    it("shows no limit while another account of the chat's provider can run", () => {
      assert.isNull(stand([[codexMain, mainReset]]));
    });

    it("returns null for Auto threads even when every account of the placeholder provider is out of usage", () => {
      const base = input(codexOut);
      assert.isNull(
        threadLimitStand({
          ...base,
          selection: { ...base.selection, quotaAwareAuto: true },
        }),
      );
      assert.isNull(
        threadLimitStand({
          ...base,
          autoRouted: true,
        }),
      );
    });
  });

  describe("Antigravity per-meter routing and known-room switching (AB#7597)", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agMain = ProviderInstanceId.make("antigravity_asd");
    const agSpare = ProviderInstanceId.make("antigravity_akucheri");
    const meterReset = "2026-11-04T12:00:00.000Z";
    const spareReset = "2026-11-04T10:00:00.000Z";
    const refusedAt = "2026-11-03T11:50:00.000Z";

    const thinkingXhigh = {
      optionDescriptors: [
        {
          id: "thinking_level",
          label: "Thinking",
          type: "select" as const,
          options: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
      ],
    };
    const agModels: ServerProvider["models"] = [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: thinkingXhigh,
      },
      {
        slug: "gemini-4-argon",
        name: "Gemini 4 Argon",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: null,
      },
    ];

    const agAccount = (
      instanceId: ProviderInstanceId,
      usage: {
        readonly gemini?: number;
        readonly argon?: number;
        readonly thirdParty?: number;
      } = {},
    ) =>
      provider(instanceId, {
        driver: antigravity,
        models: agModels,
        usageLimits: {
          checkedAt: "2026-11-03T11:59:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session" as const,
              label: "Gemini",
              usedPercent: usage.gemini ?? 10,
              resetsAt: meterReset,
            },
            {
              id: "gemini-argon-5h",
              kind: "session" as const,
              label: "Argon",
              usedPercent: usage.argon ?? 10,
              resetsAt: meterReset,
            },
            {
              id: "3p-5h",
              kind: "session" as const,
              label: "Third-party",
              usedPercent: usage.thirdParty ?? 10,
              resetsAt: meterReset,
            },
          ],
        },
      });

    const agSettings = () => ({
      ...settings([agMain, agSpare, primary]),
      providerInstances: {
        [agMain]: { driver: antigravity, enabled: true },
        [agSpare]: { driver: antigravity, enabled: true },
        [primary]: { driver: claude, enabled: true },
      },
    });

    it.each([
      ["gemini-4-carbon", "gemini-carbon"],
      ["gemini-pro-orchestrator-argon", "gemini-argon"],
    ] as const)("uses the shared Gemini quota for %s unless separately metered", (model, scope) => {
      const account = agAccount(agMain);
      const weekly = {
        id: "gemini-weekly",
        scope: "gemini-default",
        kind: "weekly",
        label: "Gemini",
        usedPercent: 100,
        resetsAt: meterReset,
      } as const;
      const eligibility = (dedicated: boolean, at = nowMs) =>
        automaticAccountEligibility(
          {
            ...account,
            auth: { status: "authenticated", funding: "included" },
            models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
            usageLimits: {
              checkedAt: "2026-11-03T11:59:00.000Z",
              source: "antigravity-acp",
              windows: dedicated
                ? [weekly, { ...weekly, id: scope + "-weekly", scope, usedPercent: 10 }]
                : [weekly],
            },
          },
          { settings: agSettings(), projectId, model, nowMs: at, recordedLimits: new Map() },
        );
      assert.equal(eligibility(true).kind, "eligible");
      assert.equal(eligibility(false, Date.parse(meterReset) + 1).kind, "eligible");
      assert.deepEqual(eligibility(false), {
        kind: "usage_limited",
        model,
        onCredits: false,
        limitedUntilMs: Date.parse(meterReset),
      });
    });

    it.each([
      {
        meter: "third-party",
        model: "claude-opus-5-5",
        otherMeter: "gemini-default",
      },
      {
        meter: "gemini-default",
        model: "gemini-4-neon",
        otherMeter: "third-party",
      },
      {
        meter: "gemini-argon",
        model: "gemini-4-argon",
        otherMeter: "third-party",
      },
    ] as const)(
      "fails an Antigravity launch on $meter over by per-meter room",
      ({ meter, model, otherMeter }) => {
        const base = {
          settings: agSettings(),
          providers: [agAccount(agMain), agAccount(agSpare), provider(primary)],
          mcpSignInsNeeded: new Map(),
          nowMs,
          projectId,
          selection: { instanceId: agMain, model },
        };

        // Refused on agMain only -> moves to agSpare on the same provider.
        assert.deepEqual(
          failoverLimitedLaunch({
            ...base,
            recordedLimits: new Map([
              [agMain, [{ resetAt: meterReset, refusedAt, modelScope: meter }]],
            ]),
          }),
          { selection: { instanceId: agSpare, model }, failover: { reason: "usageLimit" } },
        );

        // Refused on every Antigravity account -> moves to Claude.
        const crossMove = failoverLimitedLaunch({
          ...base,
          recordedLimits: new Map([
            [agMain, [{ resetAt: meterReset, refusedAt, modelScope: meter }]],
            [agSpare, [{ resetAt: spareReset, refusedAt, modelScope: meter }]],
          ]),
        });
        assert.include(crossMove.selection, { instanceId: primary, model: "claude-opus-5-5" });
        assert.deepEqual(crossMove.failover, { reason: "usageLimit", crossProviderFrom: agMain });

        // Another meter refused on every Antigravity account -> own meter still has room, so stays put.
        assert.deepEqual(
          failoverLimitedLaunch({
            ...base,
            recordedLimits: new Map([
              [agMain, [{ resetAt: meterReset, refusedAt, modelScope: otherMeter }]],
              [agSpare, [{ resetAt: spareReset, refusedAt, modelScope: otherMeter }]],
            ]),
          }),
          { selection: base.selection, failover: null },
        );
      },
    );

    // A refusal 90 minutes before `nowMs`, so readings past the minimum hold are still in the past.
    const meterRefusedAt = "2026-11-03T10:30:00.000Z";
    const meterReadAt = (
      usage: Parameters<typeof agAccount>[1],
      readAt: string,
      extra: ReadonlyArray<NonNullable<ServerProvider["usageLimits"]>["windows"][number]> = [],
      drop: ReadonlyArray<string> = [],
    ): ServerProvider => {
      const read = agAccount(agMain, usage);
      return {
        ...read,
        usageLimits: {
          ...read.usageLimits!,
          windows: [...read.usageLimits!.windows, ...extra]
            .filter((window) => !drop.includes(window.id))
            .map((window) => ({ ...window, observedAt: window.observedAt ?? readAt })),
        },
      };
    };
    const meterContext = (account: ServerProvider) => ({
      settings: agSettings(),
      providers: [account],
      mcpSignInsNeeded: new Map(),
      nowMs,
      projectId,
      recordedLimits: new Map([
        [
          agMain,
          [
            { resetAt: meterReset, refusedAt: meterRefusedAt, modelScope: "gemini-default" },
            { resetAt: meterReset, refusedAt: meterRefusedAt, modelScope: "gemini-argon" },
            { resetAt: meterReset, refusedAt: meterRefusedAt, modelScope: "third-party" },
          ],
        ],
      ]),
    });
    const roomsFor = (account: ServerProvider) => {
      const context = meterContext(account);
      return ["gemini-4-neon", "gemini-4-argon", "claude-opus-5-5"].map((model) =>
        AccountRouting.modelWithRoom(account, { ...context, model }),
      );
    };

    it.each([
      {
        case: "a reading past the minimum hold shows room",
        usedPercent: 1,
        readAt: "2026-11-03T11:59:00.000Z",
        room: true,
      },
      {
        case: "a later reading is still used up",
        usedPercent: 100,
        readAt: "2026-11-03T11:59:00.000Z",
        room: false,
      },
      {
        // The server re-reads usage right after a refusal; Antigravity can refuse under 100%.
        case: "the reading falls inside the minimum hold",
        usedPercent: 1,
        readAt: "2026-11-03T11:20:00.000Z",
        room: false,
      },
      {
        case: "the reading predates the refusal",
        usedPercent: 1,
        readAt: "2026-11-03T10:20:00.000Z",
        room: false,
      },
    ])("frees a Gemini meter refusal only when $case", ({ usedPercent, readAt, room }) => {
      const account = meterReadAt(
        { gemini: usedPercent, argon: usedPercent, thirdParty: 100 },
        readAt,
      );
      assert.deepEqual(
        roomsFor(account),
        room ? ["gemini-4-neon", "gemini-4-argon", null] : [null, null, null],
      );
      assert.equal(
        AccountRouting.recoveryRoomAt({
          ...meterContext(account),
          selection: { instanceId: agMain, model: "gemini-4-neon" },
          stopped: { instanceId: agMain, model: "gemini-4-neon" },
        }),
        room ? nowMs : Infinity,
      );
    });

    it("keeps a meter held while any of its windows is used up or was not read again", () => {
      const weekly = {
        id: "gemini-weekly",
        kind: "weekly" as const,
        label: "Gemini weekly",
        // The parser tags each Antigravity window with its meter; an untagged weekly bar is unknown.
        scope: "gemini-default" as const,
        resetsAt: meterReset,
      };
      const readAt = "2026-11-03T11:59:00.000Z";
      const usage = { gemini: 1, argon: 1, thirdParty: 100 };
      assert.deepEqual(roomsFor(meterReadAt(usage, readAt, [{ ...weekly, usedPercent: 100 }])), [
        null,
        "gemini-4-argon",
        null,
      ]);
      assert.deepEqual(
        roomsFor(
          meterReadAt(usage, readAt, [
            { ...weekly, usedPercent: 1, observedAt: "2026-11-03T11:00:00.000Z" },
          ]),
        ),
        [null, "gemini-4-argon", null],
      );
      // No Argon bar in the reading: nothing shows its meter has room, so its refusal holds.
      assert.deepEqual(roomsFor(meterReadAt(usage, readAt, [], ["gemini-argon-5h"])), [
        "gemini-4-neon",
        null,
        null,
      ]);
    });

    it("frees no refusal from an unavailable reading or a scope without its own meter", () => {
      const account = meterReadAt(
        { gemini: 1, argon: 1, thirdParty: 1 },
        "2026-11-03T11:59:00.000Z",
      );
      assert.isFalse(
        meterReadingShowsRoom(
          {
            ...account,
            usageLimits: { ...account.usageLimits!, unavailable: { reason: "probeFailed" } },
          },
          "gemini-default",
          meterRefusedAt,
        ),
      );
      assert.isFalse(meterReadingShowsRoom(account, "opus", meterRefusedAt));
      assert.isTrue(meterReadingShowsRoom(account, "third-party", meterRefusedAt));
    });

    it("frees a meter refusal from the first reading a full hold after it, not before", () => {
      const holdEndsAt = Date.parse(meterRefusedAt) + METER_REFUSAL_MIN_HOLD_MS;
      const usage = { gemini: 1, argon: 1, thirdParty: 1 };
      const readAt = (ms: number) =>
        meterReadAt(usage, DateTime.formatIso(DateTime.makeUnsafe(ms)));
      assert.isTrue(meterReadingShowsRoom(readAt(holdEndsAt), "gemini-default", meterRefusedAt));
      assert.isFalse(
        meterReadingShowsRoom(readAt(holdEndsAt - 1), "gemini-default", meterRefusedAt),
      );
      const unread = readAt(holdEndsAt);
      const withoutReadTimes: ServerProvider = {
        ...unread,
        usageLimits: {
          ...unread.usageLimits!,
          windows: unread.usageLimits!.windows.map(
            ({ observedAt: _observedAt, ...window }) => window,
          ),
        },
      };
      assert.isFalse(meterReadingShowsRoom(withoutReadTimes, "gemini-default", meterRefusedAt));
      assert.isFalse(meterReadingShowsRoom(readAt(holdEndsAt), "gemini-default", "not a time"));
    });

    it("gates account switching on known per-model room rather than only a driver allow-list", () => {
      const customDriver = ProviderDriverKind.make("custom-quota-driver");
      const customA = ProviderInstanceId.make("custom_a");
      const customB = ProviderInstanceId.make("custom_b");
      const customModels: ServerProvider["models"] = [
        { slug: "custom-pro", name: "Custom Pro", isCustom: false, capabilities: null },
      ];
      const customAccount = (
        instanceId: ProviderInstanceId,
        usedPercent?: number,
      ): ServerProvider =>
        provider(instanceId, {
          driver: customDriver,
          models: customModels,
          ...(usedPercent === undefined
            ? {}
            : {
                usageLimits: {
                  checkedAt: "2026-11-03T11:59:00.000Z",
                  windows: [
                    {
                      id: "pro-5h",
                      kind: "session" as const,
                      label: "Pro",
                      model: "custom-pro",
                      usedPercent,
                      resetsAt: meterReset,
                    },
                  ],
                },
              }),
        });
      const customSettings = {
        ...settings([customA, customB, primary]),
        providerInstances: {
          [customA]: { driver: customDriver, enabled: true },
          [customB]: { driver: customDriver, enabled: true },
          [primary]: { driver: claude, enabled: true },
        },
      };

      // Without usage windows or refusals, an unknown driver is not switched.
      assert.deepEqual(
        accountsWithRoom({
          settings: customSettings,
          providers: [customAccount(customA), customAccount(customB)],
          recordedLimits: new Map(),
          mcpSignInsNeeded: new Map(),
          nowMs,
          projectId,
          driver: customDriver,
          model: "custom-pro",
        }),
        [],
      );

      const launch = (providers: ReadonlyArray<ServerProvider>) =>
        failoverLimitedLaunch({
          settings: customSettings,
          providers,
          recordedLimits: new Map(),
          mcpSignInsNeeded: new Map(),
          nowMs,
          projectId,
          selection: { instanceId: customA, model: "custom-pro" },
        });

      // With live per-model usage windows, switching moves from exhausted customA to customB.
      assert.deepEqual(
        launch([customAccount(customA, 100), customAccount(customB, 15), provider(primary)]),
        {
          selection: { instanceId: customB, model: "custom-pro" },
          failover: { reason: "usageLimit" },
        },
      );

      // When every account of the custom driver is out on custom-pro, moves to Claude.
      const crossRoute = launch([
        customAccount(customA, 100),
        customAccount(customB, 100),
        provider(primary),
      ]);
      assert.include(crossRoute.selection, { instanceId: primary, model: "claude-opus-5-5" });
      assert.deepEqual(crossRoute.failover, { reason: "usageLimit", crossProviderFrom: customA });
    });
  });
});

describe("usageBlock", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const codexMain = ProviderInstanceId.make("codex_main");
  const codexSpare = ProviderInstanceId.make("codex_spare");
  const resets = new Map([
    [primary, "2026-11-03T15:00:00.000Z"],
    [second, "2026-11-03T14:00:00.000Z"],
    [third, "2026-11-03T16:00:00.000Z"],
    [codexMain, "2026-11-03T18:00:00.000Z"],
    [codexSpare, "2026-11-03T17:00:00.000Z"],
  ]);
  const base = settings([primary, second, third]);
  const block = (input: {
    readonly limited: ReadonlyArray<ProviderInstanceId>;
    readonly launches?: boolean;
    readonly switching?: boolean;
    readonly delegates?: ReadonlyArray<ProviderDriverKind>;
  }) =>
    usageBlock({
      selection: input.launches === false ? null : { instanceId: third, model: "claude-opus-5-5" },
      projectId,
      delegates: input.delegates ?? [],
      providers: [
        provider(third),
        provider(second),
        provider(primary),
        provider(codexMain, { driver: codexDriver }),
        provider(codexSpare, { driver: codexDriver }),
      ],
      settings: {
        ...base,
        providerInstances: {
          ...base.providerInstances,
          [codexMain]: { driver: codexDriver },
          [codexSpare]: { driver: codexDriver },
        },
        failoverLimitedThreads: input.switching ?? true,
      },
      recordedLimits: new Map(
        input.limited.map((id) => [
          id,
          [{ resetAt: resets.get(id) ?? null, refusedAt: "2026-11-03T11:00:00Z" }],
        ]),
      ),
      nowMs,
    });

  it.each([
    {
      name: "holds a launch while every account of its provider is out, until the first has room",
      input: { limited: [primary, second, third] },
      expected: {
        driver: claude,
        until: "2026-11-03T14:00:00.000Z",
        accounts: [third, second, primary],
      },
    },
    { name: "starts while any account has room", input: { limited: [third, primary] } },
    {
      name: "with switching off, judges the task's own account alone",
      input: { limited: [third], switching: false },
      expected: { driver: claude, until: "2026-11-03T16:00:00.000Z", accounts: [third] },
    },
    {
      name: "holds a run while every account of a delegate provider is out",
      input: { limited: [codexMain, codexSpare], delegates: [codexDriver] },
      expected: {
        driver: codexDriver,
        until: "2026-11-03T17:00:00.000Z",
        accounts: [codexMain, codexSpare],
      },
    },
    {
      name: "judges a run sent to an existing thread by its delegates alone",
      input: {
        limited: [primary, second, third, codexMain],
        launches: false,
        delegates: [codexDriver],
      },
    },
    {
      name: "names the provider that has room last",
      input: { limited: [primary, second, third, codexMain, codexSpare], delegates: [codexDriver] },
      expected: {
        driver: codexDriver,
        until: "2026-11-03T17:00:00.000Z",
        accounts: [third, second, primary, codexMain, codexSpare],
      },
    },
  ])("$name", ({ input, expected }) => {
    assert.deepEqual(block(input), expected ?? null);
  });
});

it.effect.each([
  { behavior: "waits for the pinned account when sibling usage is unread", siblingHasUsage: false },
  { behavior: "routes to a sibling with known room", siblingHasUsage: true },
])("scheduled Cursor continuation $behavior (AB#10745)", ({ siblingHasUsage }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const driver = ProviderDriverKind.make("cursor");
    const own = ProviderInstanceId.make("cursor_main");
    const sibling = ProviderInstanceId.make("cursor_spare");
    const resetAt = "2026-11-03T20:00:00.000Z";
    const continuation = { currentInstanceId: own };
    const request = {
      selection: { instanceId: own, model: "claude-opus-5-5" },
      projectId,
    };
    const siblingUsage = {
      checkedAt: "2026-11-03T11:59:00.000Z",
      windows: [
        {
          id: "apiPercentUsed",
          kind: "session" as const,
          label: "API",
          usedPercent: 20,
          resetsAt: resetAt,
        },
      ],
    };
    const layer = AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          ServerSettings.layerTest({
            failoverLimitedThreads: true,
            providerInstances: {
              [own]: { driver, enabled: true },
              [sibling]: { driver, enabled: true },
            },
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () =>
              Effect.succeed(
                new Map([[own, [{ refusedAt: "2026-11-03T11:50:00.000Z", resetAt }]]]),
              ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(own, { driver }),
              provider(sibling, {
                driver,
                ...(siblingHasUsage ? { usageLimits: siblingUsage } : {}),
              }),
            ]),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const routing = yield* AccountRouting.AccountRouting;
      const block = yield* routing.scheduledRunBlock({ ...request, delegates: [], continuation });
      const selection = yield* routing.route({
        ...request,
        ...continuation,
        scheduled: true,
        scheduledContinuation: {},
      });
      if (siblingHasUsage) {
        assert.isNull(block);
        assert.equal(selection.instanceId, sibling);
      } else {
        assert.equal(selection.instanceId, own);
        assert.deepEqual(block, { driver, until: resetAt, accounts: [own] });
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reads a held account's usage at most hourly, and frees it once the usage has room", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-03T12:00:00.000Z"));
    const lifted = yield* Ref.make(false);
    const reads = yield* Ref.make(0);
    const usage = (checkedAt: string, usedPercent: number) => ({
      checkedAt,
      windows: [
        {
          id: "five_hour",
          kind: "session" as const,
          label: "5h",
          usedPercent,
          resetsAt: "2026-11-03T20:00:00.000Z",
        },
      ],
    });
    const layer = AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderMcp.ProviderMcp)({}),
          ServerSettings.layerTest({ providerInstances: { [primary]: { driver: claude } } }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () =>
              Ref.get(lifted).pipe(
                Effect.map(
                  (done) =>
                    new Map(
                      done
                        ? []
                        : [
                            [
                              primary,
                              [
                                {
                                  refusedAt: "2026-11-03T11:00:00.000Z",
                                  resetAt: "2026-11-03T20:00:00.000Z",
                                },
                              ],
                            ],
                          ],
                    ),
                ),
              ),
            liftUsageLimitHolds: () => Ref.set(lifted, true),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(primary, { usageLimits: usage("2026-11-03T10:00:00.000Z", 40) }),
            ]),
            // A stream-only reply cannot establish which windows exist; the full read an hour later finds room.
            refreshInstance: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(reads, (value) => value + 1);
                const now = DateTime.formatIso(yield* DateTime.now);
                return [
                  provider(primary, {
                    usageLimits: {
                      ...usage(now, 30),
                      ...(count === 1 ? { streamOnly: true as const } : {}),
                    },
                  }),
                ];
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const routing = yield* AccountRouting.AccountRouting;
      const check = routing.scheduledRunBlock({
        selection: { instanceId: primary, model: "claude-opus-5-5" },
        projectId,
        delegates: [],
      });
      assert.deepEqual(yield* check, {
        driver: claude,
        until: "2026-11-03T20:00:00.000Z",
        accounts: [primary],
      });
      yield* TestClock.adjust("59 minutes");
      assert.equal((yield* check)?.until, "2026-11-03T20:00:00.000Z");
      assert.equal(yield* Ref.get(reads), 1);

      yield* TestClock.adjust("1 minute");
      assert.equal(yield* check, null);
      assert.equal(yield* Ref.get(reads), 2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  {
    name: "frees it on the first read whose app-server says usage is allowed",
    answers: [false, true],
    usedPercent: 20,
    freed: true,
  },
  {
    name: "leaves it to the hourly path while the app-server gives no answer",
    answers: [null, undefined],
    usedPercent: 20,
    freed: false,
  },
  {
    name: "believes the app-server's yes over a window it still shows at 100%",
    answers: [false, true],
    usedPercent: 100,
    freed: true,
  },
  {
    // A failed read keeps the last one, whose yes predates the refusal.
    name: "does not believe a yes read before the refusal that a streamed update carried past it",
    answers: [false, true],
    usedPercent: 20,
    freed: false,
    readBeforeRefusal: true,
  },
] as const)(
  "reads a held Codex account every ten minutes: $name",
  ({ answers, usedPercent, freed, ...row }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-03T12:00:00.000Z"));
      const codexAccount = ProviderInstanceId.make("codex_main");
      const codexDriver = ProviderDriverKind.make("codex");
      const lifted = yield* Ref.make<string | null>(null);
      const reads = yield* Ref.make(0);
      // What the app-server answers to account/rateLimits/read on each read.
      const appServerRead = (allowed: boolean | null | undefined) => ({
        rateLimits: { primary: { usedPercent, windowDurationMins: 300 } },
        ...(allowed === undefined ? {} : { ordinaryUsageAllowed: allowed }),
      });
      const codexProvider = (usageLimits?: ServerProvider["usageLimits"]) =>
        provider(codexAccount, { driver: codexDriver, ...(usageLimits ? { usageLimits } : {}) });
      const latest = yield* Ref.make(codexProvider());
      const layer = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderMcp.ProviderMcp)({}),
            ServerSettings.layerTest({
              providerInstances: { [codexAccount]: { driver: codexDriver } },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () =>
                Ref.get(lifted).pipe(
                  Effect.map(
                    (done) =>
                      new Map(
                        done !== null
                          ? []
                          : [
                              [
                                codexAccount,
                                [
                                  {
                                    refusedAt: "2026-11-03T11:55:00.000Z",
                                    resetAt: "2026-11-03T20:00:00.000Z",
                                  },
                                ],
                              ],
                            ],
                      ),
                  ),
                ),
              liftUsageLimitHolds: (_, at) => Ref.set(lifted, DateTime.formatIso(at)),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Ref.get(latest).pipe(Effect.map((entry) => [entry])),
              refreshInstance: () =>
                Effect.gen(function* () {
                  const count = yield* Ref.updateAndGet(reads, (value) => value + 1);
                  // A reading taken a minute ago, as a cached one is.
                  const readAt = DateTime.formatIso(
                    DateTime.subtract(yield* DateTime.now, { minutes: 1 }),
                  );
                  const read = appServerRead(answers[count - 1]);
                  const limits = codexRateLimitsToLimits({
                    read,
                    checkedAt: "readBeforeRefusal" in row ? "2026-11-03T11:50:00.000Z" : readAt,
                  });
                  const next = codexProvider(
                    "readBeforeRefusal" in row
                      ? { ...limits, checkedAt: readAt, accountReadAt: limits.checkedAt }
                      : limits,
                  );
                  yield* Ref.set(latest, next);
                  return [next];
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        // Ten minutes after the refusal is the first read.
        yield* TestClock.adjust("4 minutes");
        assert.isFalse(yield* routing.releaseAllowedHolds);
        assert.equal(yield* Ref.get(reads), 0);

        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* routing.releaseAllowedHolds);
        assert.equal(yield* Ref.get(reads), 1);
        assert.isNull(yield* Ref.get(lifted));

        yield* TestClock.adjust("9 minutes");
        assert.isFalse(yield* routing.releaseAllowedHolds);
        assert.equal(yield* Ref.get(reads), 1);

        yield* TestClock.adjust("1 minute");
        assert.equal(yield* routing.releaseAllowedHolds, freed);
        assert.equal(yield* Ref.get(reads), 2);
        // The lift ends at the reading, so a refusal after it still holds.
        assert.equal(yield* Ref.get(lifted), freed ? "2026-11-03T12:14:00.000Z" : null);
        // A freed account is one routing may send work to again.
        assert.equal((yield* routing.limits()).accounts.has(codexAccount), !freed);
      }).pipe(Effect.provide(layer));
    }),
);

describe("accountsWithRoom", () => {
  const room = (
    needingSignIn: ReadonlyArray<ProviderInstanceId>,
  ): ReadonlyArray<ProviderInstanceId> =>
    accountsWithRoom({
      driver: claude,
      projectId,
      model: "claude-opus-5-5",
      providers: [provider(third), provider(second), provider(primary)],
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(needingSignIn),
      nowMs,
    }).map((account) => account.instanceId);

  it.each([
    ["keeps the saved order when every sign-in is in place", [], [primary, second, third]],
    [
      "puts accounts that must sign in again last, in their order",
      [primary, third],
      [second, primary, third],
    ],
  ] as const)("%s", (_, needingSignIn, expected) => {
    assert.deepEqual(room(needingSignIn), expected);
  });
});

describe("verified funding for automatic admission", () => {
  const antigravity = ProviderDriverKind.make("antigravity");
  const custom = ProviderDriverKind.make("custom-local-agent");
  const weeklyReset = "2026-11-06T00:00:00.000Z";

  it.effect("does not ask stream-only accounts for a full read during Auto launch", () => {
    const account = provider(primary, {
      models: autoOpusModels,
      auth: { status: "authenticated", funding: "included" },
      expectedRateWindows: ["five_hour", "seven_day"],
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        streamOnly: true,
        windows: [
          { id: "five_hour", label: "Session", kind: "session", usedPercent: 20 },
          {
            id: "seven_day",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 40,
            resetsAt: weeklyReset,
          },
        ],
      },
    });
    const requested: string[][] = [];
    const layer = Layer.mergeAll(
      ServerSettings.layerTest({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { [primary]: { driver: claude, enabled: true } },
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
      }),
      Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([account]),
        refreshUsageIfStale: ({ instanceIds, staleObservations }) => {
          if (instanceIds.includes(primary)) requested.push([...staleObservations(account)]);
          return Effect.succeed([account]);
        },
        autoWorkspaceModels: ({ provider }) => Effect.succeed(provider.models),
        fundingForWorkspace: () => Effect.succeed("included" as const),
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const routing = yield* AccountRouting.AccountRouting;
      const ctx = yield* routing.quotaCandidateContext({
        projectId,
        cwd: "/workspace",
        registered: new Set([primary]),
        seats: [],
      });
      assert.deepEqual(requested, [[]]);
      assert.deepEqual(
        ctx.selections.map((s) => s.instanceId),
        [primary],
      );
    }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(layer))));
  });

  it.effect(
    "reconciles legacy thinking_level on model-less seat targets with canonical thought_level requiredOptions during workspace funding checks",
    () => {
      const id = ProviderInstanceId.make("acpWorkspace");
      const acpDriver = ProviderDriverKind.make("acpRegistry");
      const selectOpt = (optId: string, values: ReadonlyArray<string>) => ({
        id: optId,
        label: optId,
        type: "select" as const,
        options: values.map((v) => ({ id: v, label: v })),
      });
      const mkModel = (
        slug: string,
        optionDescriptors: ReadonlyArray<ReturnType<typeof selectOpt>>,
        isDefault = false,
      ) => ({
        slug,
        name: slug,
        isDefault,
        isCustom: false,
        capabilities: { optionDescriptors },
      });
      const workspaceProvider = provider(id, {
        driver: acpDriver,
        auth: { status: "authenticated", fundingScope: "workspace" },
        models: [
          mkModel("m-base", [selectOpt("thought_level", ["high"])], true),
          mkModel("m-req", [selectOpt("thought_level", ["high"]), selectOpt("mode", ["deep"])]),
          mkModel("m-target", [selectOpt("thought_level", ["high"]), selectOpt("extra", ["yes"])]),
          mkModel("m-both", [
            selectOpt("thought_level", ["high"]),
            selectOpt("extra", ["yes"]),
            selectOpt("mode", ["deep"]),
          ]),
        ],
      });
      const layer = Layer.mergeAll(
        ServerSettings.layerTest({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: { [id]: { driver: acpDriver, enabled: true } },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([workspaceProvider]),
          refreshUsageIfStale: () => Effect.succeed([workspaceProvider]),
          autoWorkspaceModels: ({ provider }) => Effect.succeed(provider.models),
          fundingForWorkspace: () => Effect.succeed("included" as const),
        }),
      );
      return Effect.gen(function* () {
        const accounts = yield* AccountRouting.AccountRouting;
        const ctx = yield* accounts.quotaCandidateContext({
          projectId,
          cwd: "/workspace-both",
          registered: new Set([id]),
          requiredOptions: [
            { id: "thought_level", value: "high" },
            { id: "mode", value: "deep" },
          ],
          seats: [
            {
              id: "seat-merged",
              targets: [
                {
                  driverKind: acpDriver,
                  options: [
                    { id: "thinking_level", value: "high" },
                    { id: "extra", value: "yes" },
                  ],
                },
              ],
            },
          ],
        });
        assert.equal(ctx.workspaceFundingByModel?.get(id)?.get("m-both"), "included");

        // Symmetric direction: legacy thinking_level in requiredOptions + canonical thought_level in target.options.
        const symmetricCtx = yield* accounts.quotaCandidateContext({
          projectId,
          cwd: "/workspace-both-symmetric",
          registered: new Set([id]),
          requiredOptions: [
            { id: "thinking_level", value: "high" },
            { id: "mode", value: "deep" },
          ],
          seats: [
            {
              id: "seat-merged-symmetric",
              targets: [
                {
                  driverKind: acpDriver,
                  options: [
                    { id: "thought_level", value: "high" },
                    { id: "extra", value: "yes" },
                  ],
                },
              ],
            },
          ],
        });
        assert.equal(symmetricCtx.workspaceFundingByModel?.get(id)?.get("m-both"), "included");
      }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(layer))));
    },
  );

  it.effect.each([
    { driver: "codex", model: "gpt-6.2-astra", optionId: "reasoningEffort", retrying: false },
    { driver: "antigravity", model: "gemini-4-neon", optionId: "thought_level", retrying: true },
  ] as const)(
    "rechecks unavailable $driver accounts before choosing an Auto route (retry=$retrying)",
    ({ driver, model, optionId, retrying }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const instanceId = ProviderInstanceId.make(driver);
        const old = "2026-11-02T12:00:00.000Z";
        const ready = provider(instanceId, {
          driver: ProviderDriverKind.make(driver),
          auth: {
            status: "authenticated",
            funding: "included",
            ...(driver === "codex" ? { fundingScope: "workspace" } : {}),
          },
          models: [
            {
              slug: model,
              name: model,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: optionId,
                    label: "Reasoning effort",
                    type: "select",
                    options: [{ id: "xhigh", label: "Extra high" }],
                  },
                ],
              },
            },
          ],
        });
        const signedOut = provider(primary, {
          status: "warning",
          auth: { status: "unauthenticated" },
          checkedAt: old,
          models: [],
        });
        const snapshots = yield* Ref.make<readonly ServerProvider[]>([
          {
            ...ready,
            status: "error",
            checkedAt: retrying ? ready.checkedAt : old,
            auth: { status: "unknown" },
          },
          signedOut,
        ]);
        const probes = yield* Ref.make<readonly ProviderInstanceId[]>([]);
        const request = {
          projectId,
          cwd: "/workspace",
          registered: new Set([instanceId, primary]),
          background: true,
          seats: [],
          retrying,
        };
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const cached = yield* routing.quotaCandidateContext({ ...request, cachedOnly: true });
          assert.deepEqual(cached.selections, []);
          assert.deepEqual(yield* Ref.get(probes), []);
          const selection = yield* routing.quotaCandidateContext(request).pipe(Effect.forkChild);
          yield* TestClock.adjust("8 seconds");
          assert.isDefined(
            selection.pollUnsafe(),
            "a stalled probe must not block the ready account",
          );
          const current = yield* Fiber.join(selection);
          assert.deepEqual(current.selections, [
            {
              instanceId,
              model,
              options: [{ id: optionId, value: "xhigh" }],
            },
          ]);
          assert.isFalse(current.executableInstanceIds.has(primary));
          assert.sameMembers([...(yield* Ref.get(probes))], [instanceId, primary]);
        }).pipe(
          Effect.provide(
            AccountRouting.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  ServerSettings.layerTest({
                    ...DEFAULT_SERVER_SETTINGS,
                    providerInstances: {
                      [instanceId]: { driver: ready.driver, enabled: true },
                      [primary]: { driver: claude, enabled: true },
                    },
                  }),
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                  }),
                  Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
                  Layer.mock(ProviderRegistry.ProviderRegistry)({
                    getProviders: Ref.get(snapshots),
                    refreshUsageIfStale: () => Ref.get(snapshots),
                    autoWorkspaceModels: () => Effect.undefined,
                    fundingForWorkspace: () => Effect.succeed("included"),
                    observeAutoStartAccount: (id) =>
                      Ref.update(probes, (ids) => [...ids, id]).pipe(
                        Effect.andThen(
                          id === instanceId
                            ? Ref.set(snapshots, [ready, signedOut]).pipe(Effect.as(ready))
                            : Effect.never,
                        ),
                      ),
                  }),
                ),
              ),
            ),
          ),
        );
      }),
  );

  it.effect(
    "discovers a project-only model and rechecks devReplay/showcase after a cold registry restart",
    () => {
      const id = ProviderInstanceId.make("devReplay");
      const machine = provider(id, { driver: ProviderDriverKind.make("acpRegistry"), models: [] });
      const native = (slug: string, funded: boolean) => ({
        slug,
        name: slug,
        isDefault: true,
        isCustom: false,
        capabilities: null,
        funding: funded ? ("included" as const) : ("metered" as const),
      });
      const cache = new Map<string, ServerProvider["models"]>();
      const probes: string[] = [];
      let revoked = false;
      const layer = Layer.mergeAll(
        ServerSettings.layerTest({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: { [id]: { driver: "acpRegistry", enabled: true } },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
        }),
        Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([machine]),
          refreshUsageIfStale: () => Effect.succeed([machine]),
          autoWorkspaceModels: ({ cwd, cachedOnly }) =>
            Effect.sync(() => {
              if (!cwd) return null;
              if (!cachedOnly) {
                probes.push(cwd);
                cache.set(
                  cwd,
                  cwd === "/empty"
                    ? []
                    : [
                        cwd === "/project-a"
                          ? native("showcase", !revoked)
                          : native("other", false),
                      ],
                );
              }
              return cache.get(cwd) ?? null;
            }),
        }),
      );
      return Effect.gen(function* () {
        const accounts = yield* AccountRouting.AccountRouting;
        const registered = new Set([id]);
        const request = { projectId, cwd: "/project-a", registered, seats: [] };
        const shadow = yield* accounts.quotaCandidateContext({ ...request, cachedOnly: true });
        assert.deepEqual(shadow.selections, []);
        assert.equal(shadow.catalogEvidence, "unknown");
        assert.deepEqual(probes, []);
        const first = yield* accounts.quotaCandidateContext(request);
        const selection = { instanceId: id, model: "showcase" };
        assert.deepEqual(first.selections, [selection]);
        assert.equal(first.catalogEvidence, "known");
        const empty = { ...request, cwd: "/empty" };
        const confirmed = yield* accounts.quotaCandidateContext(empty);
        assert.deepEqual(confirmed.selections, []);
        assert.equal(confirmed.catalogEvidence, "known");
        assert.equal(
          (yield* accounts.quotaCandidateContext({ ...empty, cachedOnly: true })).catalogEvidence,
          "known",
        );
        assert.deepEqual(
          (yield* accounts.quotaCandidateContext({ ...request, cwd: "/project-b" })).selections,
          [],
        );
        assert.deepEqual(
          (yield* accounts.quotaCandidateContext({ ...request, cachedOnly: true })).selections,
          [selection],
        );
        assert.deepEqual(probes, ["/project-a", "/empty", "/project-b"]);
        const recheck = verifyInitializedAutoRoute({
          ...request,
          threadId: ThreadId.make("cold-replay"),
          accounts,
          registry: { observeAutoStartAccount: () => Effect.succeed(machine) },
          decision: {
            version: 1,
            driver: machine.driver,
            entitlement: null,
            selection,
            decidedAt: machine.checkedAt,
            workClass: "interactive",
            reason: "only_available",
            alternative: null,
            resetsAt: null,
            observedAt: null,
            inventory: "unknown",
          },
        });
        cache.clear();
        assert.isNull(yield* recheck);
        revoked = true;
        assert.equal((yield* Effect.result(recheck))._tag, "Failure");
        assert.deepEqual(probes, [
          "/project-a",
          "/empty",
          "/project-b",
          "/project-a",
          "/project-a",
        ]);
        assert.deepEqual(machine.models, []);
      }).pipe(Effect.provide(AccountRouting.layer.pipe(Layer.provide(layer))));
    },
  );

  it.effect("verifies the resolved model in the launch worktree before selecting the account", () =>
    Effect.gen(function* () {
      const routing = yield* AccountRouting.AccountRouting;
      const request = {
        projectId,
        driver: claude,
        model: opus.model,
        funding: "verified" as const,
      };
      assert.lengthOf(yield* routing.accountsWithRoom(request), 0);
      assert.lengthOf(yield* routing.accountsWithRoom({ ...request, cwd: "/root" }), 0);
      assert.deepEqual(
        (yield* routing.accountsWithRoom({ ...request, cwd: "/worktree" })).map(
          (entry) => entry.instanceId,
        ),
        [primary],
      );
    }).pipe(
      Effect.provide(
        AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest(settings([primary])),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
              }),
              Layer.mock(ProviderMcp.ProviderMcp)({
                discover: () => Effect.succeedNone,
                listLoaded: () => Effect.succeedNone,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(primary, {
                    auth: { status: "authenticated", fundingScope: "workspace" },
                  }),
                ]),
                fundingForWorkspace: ({ cwd, provider, model }) =>
                  Effect.succeed(
                    cwd === "/worktree" && provider.instanceId === primary && model === opus.model
                      ? "included"
                      : "metered",
                  ),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  it.each([
    ...["amazonBedrock", "gcp"].map((authType) => ({
      name: `${authType} with a retained included model`,
      driver: ProviderDriverKind.make("codex"),
      authType,
      modelFunding: "included" as const,
      admits: false,
    })),
    {
      name: "Google OAuth without usage metrics",
      driver: antigravity,
      authType: "oauth-personal",
      funding: "included",
      admits: true,
    },
    {
      name: "Gemini key",
      driver: antigravity,
      authType: "gemini-api-key",
      funding: "metered",
      admits: false,
    },
    {
      name: "Agent Platform",
      driver: antigravity,
      authType: "agent-platform",
      funding: "metered",
      admits: false,
    },
    {
      name: "workspace funding without a destination check",
      driver: custom,
      funding: "included",
      workspaceScoped: true,
      admits: false,
    },
    {
      name: "verified funding in this worktree",
      driver: custom,
      funding: "unknown",
      workspaceScoped: true,
      verified: "included",
      admits: true,
    },
    {
      name: "an included destination workspace on an otherwise metered account",
      driver: custom,
      funding: "metered",
      workspaceScoped: true,
      verified: "included",
      admits: true,
    },
    {
      name: "an included model on an otherwise metered account",
      driver: custom,
      funding: "metered",
      modelFunding: "included",
      admits: true,
    },
    {
      name: "a metered workspace on an otherwise included account",
      driver: custom,
      funding: "included",
      workspaceScoped: true,
      verified: "metered",
      admits: false,
    },
    {
      name: "a retained model with unknown funding in an included workspace",
      driver: custom,
      funding: "unknown",
      workspaceScoped: true,
      verified: "included",
      modelFunding: "unknown",
      admits: false,
    },
    {
      name: "a custom adapter with an included model",
      driver: custom,
      modelFunding: "included",
      admits: true,
    },
    {
      name: "a custom adapter with OAuth and no payer declaration",
      driver: custom,
      authType: "oauth-personal",
      admits: false,
    },
    {
      name: "a known driver with an unidentified payer",
      driver: claude,
      authType: "customEndpoint",
      admits: false,
    },
    {
      name: "a metered model on an included account",
      driver: custom,
      funding: "included",
      modelFunding: "metered",
      admits: false,
    },
    {
      name: "an included account disabled in the project",
      driver: custom,
      funding: "included",
      disabled: true,
      admits: false,
    },
    {
      name: "an included account held after a refusal with no metrics",
      driver: custom,
      funding: "included",
      held: true,
      admits: false,
    },
    {
      name: "an included account whose provider refused ordinary usage without a reset",
      driver: custom,
      funding: "included",
      ordinaryUsageRefused: true,
      admits: false,
    },
  ] as const)("admits $name only with verified funding and room", (row) => {
    const account = provider(primary, {
      driver: row.driver,
      auth: {
        status: "authenticated",
        ...("authType" in row ? { type: row.authType } : {}),
        ...("workspaceScoped" in row ? { fundingScope: "workspace" as const } : {}),
        ...("funding" in row ? { funding: row.funding } : {}),
      },
      models: provider(primary).models.map((model) => ({
        ...model,
        ...("modelFunding" in row ? { funding: row.modelFunding } : {}),
      })),
      ...("ordinaryUsageRefused" in row
        ? {
            usageLimits: {
              checkedAt: provider(primary).checkedAt,
              usageAllowed: false,
              windows: [],
            },
          }
        : {}),
    });
    const context = {
      providers: [account],
      ...("verified" in row ? { workspaceFunding: new Map([[primary, row.verified]]) } : {}),
      settings: {
        ...settings([primary]),
        providerInstances: { [primary]: { driver: row.driver, enabled: true } },
        projectSettingsOverrides:
          "disabled" in row
            ? { [projectId]: { providerInstances: { [primary]: { enabled: false } } } }
            : {},
      },
      nowMs,
      recordedLimits: new Map(
        "held" in row
          ? [[primary, [{ resetAt: weeklyReset, refusedAt: "2026-11-03T11:00:00Z" }]]]
          : [],
      ),
      projectId,
      driver: row.driver,
      model: opus.model,
      mcpSignInsNeeded: signIns(),
      funding: "verified" as const,
    };
    assert.deepEqual(
      accountsWithRoom(context).map(({ instanceId }) => instanceId),
      row.admits ? [primary] : [],
    );
    if ("ordinaryUsageRefused" in row) {
      assert.deepEqual(automaticAccountEligibility(account, context), {
        kind: "usage_limited",
        model: opus.model,
        onCredits: false,
        limitedUntilMs: null,
      });
    }
  });
});

describe("prepaid Codex credits", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const paid = ProviderInstanceId.make("codex_paid");
  const spare = ProviderInstanceId.make("codex_spare");
  const model = "gpt-5.5";
  const weeklyReset = "2026-11-06T00:00:00.000Z";
  const epochSeconds = (iso: string) => Date.parse(iso) / 1000;
  // What Codex's app-server answers for an account: by default the one that was refused child
  // tasks, its weekly window used up and ordinary usage refused, with credits left.
  const codexAccount = (
    instanceId: ProviderInstanceId,
    read: {
      readonly weeklyUsed?: number;
      /** Null: the account has no credits. */
      readonly balance?: string | null;
      readonly creditLimitLeft?: number;
      readonly checkedAt?: string;
    } = {},
  ) =>
    provider(instanceId, {
      driver: codexDriver,
      auth: { status: "authenticated", type: "chatgpt", funding: "included" },
      models: [{ ...provider(primary).models[0]!, slug: model, aliases: [] }],
      usageLimits: codexRateLimitsToLimits({
        checkedAt: read.checkedAt ?? "2026-11-03T11:59:00.000Z",
        read: {
          rateLimits: {
            planType: "plus",
            primary: { usedPercent: 10, windowDurationMins: 300 },
            secondary: {
              usedPercent: read.weeklyUsed ?? 100,
              windowDurationMins: 10_080,
              resetsAt: epochSeconds(weeklyReset),
            },
            ...(read.creditLimitLeft === undefined
              ? {}
              : {
                  individualLimit: {
                    remainingPercent: read.creditLimitLeft,
                    resetsAt: epochSeconds("2026-12-01T00:00:00.000Z"),
                  },
                }),
            credits:
              read.balance === null
                ? { hasCredits: false, unlimited: false }
                : { balance: read.balance ?? "25.00", hasCredits: true, unlimited: false },
          },
          ordinaryUsageAllowed: (read.weeklyUsed ?? 100) < 100,
        },
      }),
    });
  const allowed = ThreadId.make("thread:allowed");
  const delegate = ThreadId.make("thread:allowed-delegate");
  const fork = ThreadId.make("thread:allowed-fork");
  const other = ThreadId.make("thread:other");
  const cap: CodexCreditSpending = { capCredits: 3000 };
  const scopedCap: CodexCreditSpending = { capCredits: 3000, threadIds: [allowed] };
  const instancesFor = (
    optedIn: ReadonlyArray<ProviderInstanceId>,
    allowance: CodexCreditSpending = cap,
  ) =>
    Object.fromEntries(
      [paid, spare].map((id) => [
        id,
        {
          driver: codexDriver,
          ...(optedIn.includes(id) ? { config: { spendCredits: allowance } } : {}),
        },
      ]),
    );
  const settingsFor = (
    optedIn: ReadonlyArray<ProviderInstanceId>,
    allowance: CodexCreditSpending = cap,
  ) => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: instancesFor(optedIn, allowance),
    providerInstanceFailoverOrder: [paid, spare],
    failoverLimitedThreads: true,
  });
  /** Both accounts counted from their current balance, with no thread asking. */
  const counted = {
    spent: new Map([
      [paid, 0],
      [spare, 0],
    ]),
    requesters: [],
  };
  const context = (
    providers: ReadonlyArray<ServerProvider>,
    optedIn: ReadonlyArray<ProviderInstanceId>,
    creditAccess: AccountRoutingContext["creditAccess"] = counted,
    allowance: CodexCreditSpending = cap,
  ) => ({
    projectId,
    providers,
    settings: settingsFor(optedIn, allowance),
    recordedLimits: new Map(),
    mcpSignInsNeeded: signIns(),
    nowMs,
    creditAccess,
  });

  it.each([
    { name: "refuses an account at its weekly limit without the opt-in", optedIn: [], read: {} },
    { name: "admits it once spending its credits is on", optedIn: [paid], read: {}, room: true },
    { name: "refuses it when its credits are used up", optedIn: [paid], read: { balance: "0.00" } },
    {
      name: "refuses it at its monthly credit limit",
      optedIn: [paid],
      read: { creditLimitLeft: 0 },
    },
    { name: "refuses it when it has no credits", optedIn: [paid], read: { balance: null } },
    {
      name: "refuses it once the cap is spent",
      optedIn: [paid],
      read: {},
      access: { spent: new Map([[paid, 3000]]), requesters: [] },
    },
    {
      name: "refuses it before any balance is counted against the cap",
      optedIn: [paid],
      read: {},
      access: { spent: new Map(), requesters: [] },
    },
    {
      name: "refuses it to a thread outside the allowed ones",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      access: { ...counted, requesters: [other] },
    },
    {
      name: "refuses it to work no thread asked for when the allowance names threads",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
    },
    {
      name: "admits a delegate of an allowed thread",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      access: { ...counted, requesters: [delegate, allowed] },
      room: true,
    },
  ] as const)("$name", ({ optedIn, read, room, ...credits }) => {
    const input = {
      ...context(
        [codexAccount(paid, read)],
        optedIn,
        "access" in credits ? credits.access : counted,
        "allowance" in credits ? credits.allowance : cap,
      ),
      driver: codexDriver,
      model,
    };
    assert.deepEqual(
      accountsWithRoom({ ...input, funding: "verified" }).map(({ instanceId, onCredits }) => ({
        instanceId,
        onCredits,
      })),
      room === true ? [{ instanceId: paid, onCredits: true }] : [],
    );
  });

  it.each([
    { name: "spending once plan usage is used up", optedIn: [paid], read: {}, use: "spending" },
    {
      name: "standby while the plan has room",
      optedIn: [paid],
      read: { weeklyUsed: 30 },
      use: "standby",
    },
    { name: "not_enabled without the opt-in", optedIn: [], read: {}, use: "not_enabled" },
    {
      name: "out_of_scope for a thread the allowance leaves out",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      access: { ...counted, requesters: [other] },
      use: "out_of_scope",
    },
    {
      name: "cap_reached once the cap is spent",
      optedIn: [paid],
      read: {},
      access: { spent: new Map([[paid, 3000]]), requesters: [] },
      use: "cap_reached",
    },
    {
      name: "used_up with no balance left",
      optedIn: [paid],
      read: { balance: "0" },
      use: "used_up",
    },
    {
      name: "used_up at the monthly credit limit",
      optedIn: [],
      read: { creditLimitLeft: 0 },
      use: "used_up",
    },
    { name: "null without credits", optedIn: [paid], read: { balance: null }, use: null },
  ] as const)("credit use is $name", ({ optedIn, read, use, ...credits }) => {
    assert.equal(
      AccountRouting.creditUse(codexAccount(paid, read), {
        settings: settingsFor(optedIn, "allowance" in credits ? credits.allowance : cap),
        recordedLimits: new Map(),
        nowMs,
        creditAccess: "access" in credits ? credits.access : counted,
      }),
      use,
    );
  });

  it("leaves Claude's extra usage out", () => {
    const extraUsage = provider(primary, {
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 }],
        credits: { balance: "453.69", currency: "USD", unlimited: false },
      },
    });
    assert.isNull(
      AccountRouting.creditUse(extraUsage, {
        settings: settings([primary]),
        recordedLimits: new Map(),
        nowMs,
      }),
    );
  });

  it("sends new work to an account with plan usage left before one on credits", () => {
    const input = context([codexAccount(paid), codexAccount(spare, { weeklyUsed: 30 })], [paid]);
    const named = { instanceId: paid, model };
    assert.deepEqual(
      {
        room: accountsWithRoom({ ...input, driver: codexDriver, model }).map(
          (account) => account.instanceId,
        ),
        named: failoverLimitedLaunch({ ...input, selection: named }),
      },
      {
        room: [spare, paid],
        named: { selection: { ...named, instanceId: spare }, failover: { reason: "usageLimit" } },
      },
    );
  });

  it("keeps work with plan usage left off credits for an MCP sign-in", () => {
    const input = {
      ...context([codexAccount(spare, { weeklyUsed: 30 }), codexAccount(paid)], [paid]),
      mcpSignInsNeeded: signIns([spare]),
    };
    const named = { instanceId: spare, model };
    assert.deepEqual(failoverLimitedLaunch({ ...input, selection: named }), {
      selection: named,
      failover: null,
    });
  });

  describe("plan usage on any provider before prepaid credits", () => {
    const muse = ProviderDriverKind.make("muse");
    const museMain = ProviderInstanceId.make("muse_main");
    const codexLaunch: ModelSelection = { instanceId: paid, model };
    const claudeLaunch: ModelSelection = { instanceId: primary, model: "claude-opus-5-5" };
    /** A Codex account on the credits the user allowed, after it a Claude one, then a Muse one. */
    const planFirst = (options: { readonly claudeOut?: boolean; readonly muse?: boolean } = {}) => {
      const museAccount = provider(museMain, {
        driver: muse,
        models: [{ ...provider(primary).models[0]!, slug: "muse-main", aliases: [] }],
      });
      const base = context(
        [codexAccount(paid), provider(primary), ...(options.muse === true ? [museAccount] : [])],
        [paid],
      );
      return {
        ...base,
        settings: {
          ...base.settings,
          providerInstances: {
            ...base.settings.providerInstances,
            [primary]: { driver: claude },
            [museMain]: { driver: muse, enabled: true },
          },
          providerInstanceFailoverOrder: [paid, primary, museMain],
        },
        recordedLimits: new Map(
          options.claudeOut === true
            ? [[primary, [{ resetAt: "2026-11-03T20:00:00Z", refusedAt: "2026-11-03T11:00:00Z" }]]]
            : [],
        ),
      };
    };
    it("fails a launch over from credits to another provider's plan", () => {
      assert.deepEqual(failoverLimitedLaunch({ ...planFirst(), selection: codexLaunch }), {
        selection: claudeLaunch,
        failover: { reason: "usageLimit", crossProviderFrom: paid },
      });
    });

    it("keeps a launch on its credits when no other provider has plan usage", () => {
      const input = planFirst({ claudeOut: true });
      assert.equal(
        failoverLimitedLaunch({ ...input, selection: codexLaunch }).selection.instanceId,
        paid,
      );
    });

    it("takes a later provider's plan usage over an earlier provider's credits", () => {
      const input = planFirst({ claudeOut: true, muse: true });
      assert.deepEqual(failoverLimitedLaunch({ ...input, selection: claudeLaunch }), {
        selection: { instanceId: museMain, model: "muse-main" },
        failover: { reason: "usageLimit", crossProviderFrom: primary },
      });
    });
  });

  const shell = (lineage: {
    readonly parentThreadId: ThreadId | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
  }) => ({ lineage: { ...lineage, rootThreadId: allowed } }) as never;
  const shells = new Map([
    [allowed, shell({ parentThreadId: null, relationshipToParent: null })],
    [delegate, shell({ parentThreadId: allowed, relationshipToParent: "subagent" })],
    [fork, shell({ parentThreadId: allowed, relationshipToParent: "fork" })],
    [other, shell({ parentThreadId: null, relationshipToParent: null })],
  ]);
  /** The routing layer over one account whose balance reading the test moves. */
  const routingLayer = (input: {
    readonly optedIn: ReadonlyArray<ProviderInstanceId>;
    readonly reading: Ref.Ref<ServerProvider>;
    readonly allowance?: CodexCreditSpending;
    readonly held?: Ref.Ref<boolean>;
    readonly database?: Layer.Layer<SqlClient.SqlClient>;
    /** What a full read of the account finds, and how many were made. */
    readonly fresh?: {
      readonly reading: ServerProvider;
      readonly reads: Ref.Ref<number>;
      readonly wait?: Effect.Effect<void>;
    };
    /** The runs underway, and how many times they were looked up. */
    readonly underway?: {
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly reads: Ref.Ref<number>;
    };
  }) =>
    AccountRouting.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderMcp.ProviderMcp)({ listLoaded: () => Effect.succeedNone }),
          ServerSettings.layerTest({
            providerInstances: instancesFor(input.optedIn, input.allowance),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getUsageLimitedProviderInstances: () =>
              (input.held === undefined ? Effect.succeed(false) : Ref.get(input.held)).pipe(
                Effect.map(
                  (refused) =>
                    new Map(
                      refused
                        ? [[paid, [{ refusedAt: "2026-11-03T11:00:00.000Z", resetAt: null }]]]
                        : [],
                    ),
                ),
              ),
            liftUsageLimitHolds: () =>
              input.held === undefined ? Effect.void : Ref.set(input.held, false),
            getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            getRunsUnderwayOn: (instanceIds) =>
              input.underway === undefined
                ? Effect.succeed([])
                : Ref.update(input.underway.reads, (reads) => reads + 1).pipe(
                    Effect.as(
                      input.underway.runs.filter((run) =>
                        instanceIds.includes(run.providerInstanceId),
                      ),
                    ),
                  ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            autoWorkspaceModels: ({ provider }) => Effect.succeed(provider.models),
            getProviders: Ref.get(input.reading).pipe(Effect.map((reading) => [reading])),
            refreshInstance: () =>
              input.fresh === undefined
                ? Effect.die("No full read was expected.")
                : Ref.update(input.fresh.reads, (reads) => reads + 1).pipe(
                    Effect.andThen(input.fresh.wait ?? Effect.void),
                    Effect.andThen(Ref.set(input.reading, input.fresh.reading)),
                    Effect.as([input.fresh.reading]),
                  ),
            streamChanges: Stream.empty,
          }),
          input.database ?? SqlitePersistence.layerMemory,
        ),
      ),
    );
  const launchOnPaid = (requesterThreadId?: ThreadId) =>
    AccountRouting.AccountRouting.use((routing) =>
      routing.launchLimit({
        projectId,
        selection: { instanceId: paid, model },
        ...(requesterThreadId === undefined ? {} : { requesterThreadId }),
      }),
    );

  it.effect.each([
    {
      name: "refused until its weekly reset without the opt-in",
      optedIn: [],
      read: {},
      expected: { limitedUntil: weeklyReset, credits: "not_enabled" },
    },
    {
      name: "admitted on its prepaid credits with the opt-in",
      optedIn: [paid],
      read: {},
      expected: { credits: "spending" },
    },
    {
      name: "refused to a thread the allowance leaves out",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      requester: other,
      expected: { limitedUntil: weeklyReset, credits: "out_of_scope" },
    },
    {
      name: "admitted to a delegate of an allowed thread",
      optedIn: [paid],
      read: {},
      allowance: scopedCap,
      requester: delegate,
      expected: { credits: "spending" },
    },
    {
      name: "admitted with plan usage left",
      optedIn: [],
      read: { weeklyUsed: 30, balance: null },
      expected: {},
    },
  ] as const)(
    "a release reports what admission does next: $name",
    ({ optedIn, read, expected, ...credits }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const requesterThreadId = "requester" in credits ? credits.requester : undefined;
        const layer = routingLayer({
          optedIn,
          reading: yield* Ref.make(codexAccount(paid, read)),
          held: yield* Ref.make(true),
          ...("allowance" in credits ? { allowance: credits.allowance } : {}),
        });
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const report = yield* routing.retryAccount(paid, { requesterThreadId });
          const refusal = yield* launchOnPaid(requesterThreadId);
          assert.deepEqual(report, expected);
          assert.equal(refusal?.limitedUntil, report.limitedUntil);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("previews cached credit declines without changing the live spending ledger", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid));
      const layer = routingLayer({
        optedIn: [paid],
        reading,
        allowance: { capCredits: 5 },
      });
      yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        const sql = yield* SqlClient.SqlClient;
        const ledger = sql`SELECT last_balance, spent_credits FROM prepaid_credit_spend WHERE instance_id = ${paid}`;
        const request = {
          projectId,
          cwd: null,
          registered: new Set([paid]),
          seats: [],
          cachedOnly: true,
        };
        const original = yield* ledger;
        assert.deepEqual(original, [{ last_balance: 25, spent_credits: 0 }]);
        for (const [balance, expected] of [
          ["22", 3],
          ["19", 6],
          [null, undefined],
        ] as const) {
          const provider = codexAccount(paid, { balance });
          yield* Ref.set(reading, provider);
          const preview = yield* routing.quotaCandidateContext(request);
          assert.equal(preview.creditAccess?.spent.get(paid), expected);
          if (expected !== undefined)
            assert.equal(
              AccountRouting.creditUse(provider, preview),
              expected < 5 ? "spending" : "cap_reached",
            );
          assert.deepEqual(yield* ledger, original);
        }
        yield* Ref.set(
          reading,
          codexAccount(paid, { balance: "24", checkedAt: "2026-11-03T11:50:00Z" }),
        );
        assert.isFalse(
          (yield* routing.quotaCandidateContext(request)).creditAccess!.spent.has(paid),
        );
        const replacement = codexAccount(paid, { balance: "22" });
        yield* Ref.set(reading, {
          ...replacement,
          usageLimits: { ...replacement.usageLimits!, accountKey: "different-login" },
        });
        assert.isFalse(
          (yield* routing.quotaCandidateContext(request)).creditAccess!.spent.has(paid),
        );
        yield* Ref.set(reading, codexAccount(paid, { balance: "22" }));
        yield* routing.quotaCandidateContext({ ...request, refreshWorkspaceInstanceId: paid });
        assert.deepEqual(yield* ledger, [{ last_balance: 22, spent_credits: 3 }]);
        yield* sql`DELETE FROM prepaid_credit_spend WHERE instance_id = ${paid}`;
        assert.isFalse(
          (yield* routing.quotaCandidateContext(request)).creditAccess!.spent.has(paid),
        );
        assert.deepEqual(yield* ledger, []);
      }).pipe(Effect.provide(Layer.merge(SqlitePersistence.layerMemory, layer)));
    }),
  );

  it.effect("stops admitting once the balance has fallen by the cap, counting no top-up", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid));
      yield* Effect.gen(function* () {
        // 25 to 22 spends 3; the top-up to 40 spends nothing; 40 to 38 spends the last 2.
        const launches = yield* Effect.forEach(["25.00", "22.00", "40.00", "38.00"], (balance) =>
          Ref.set(reading, codexAccount(paid, { balance })).pipe(
            Effect.andThen(launchOnPaid()),
            Effect.map((limit) => limit?.credits ?? "admitted"),
          ),
        );
        const grant = (yield* AccountRouting.AccountRouting.use((routing) =>
          routing.limits(),
        )).grants.get(paid);
        assert.deepEqual(
          { launches, grant },
          {
            launches: ["admitted", "admitted", "admitted", "cap_reached"],
            grant: { capCredits: 5, spentCredits: 5, remainingCredits: 0 },
          },
        );
      }).pipe(
        Effect.provide(routingLayer({ optedIn: [paid], reading, allowance: { capCredits: 5 } })),
      );
    }),
  );

  it.effect("keeps counting against the cap across a restart", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-credit-spend-"));
    const database = () =>
      SqlitePersistence.layerFromPath(NodePath.join(tempDir, "state.sqlite")).pipe(
        Layer.provide(NodeServices.layer),
      );
    return Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid, { balance: "9880" }));
      const boot = () =>
        routingLayer({ optedIn: [paid], reading, database: Layer.orDie(database()) });
      yield* launchOnPaid().pipe(Effect.provide(boot()));
      yield* Ref.set(reading, codexAccount(paid, { balance: "9500" }));
      yield* launchOnPaid().pipe(Effect.provide(boot()));
      const grant = yield* AccountRouting.AccountRouting.use((routing) => routing.limits()).pipe(
        Effect.map((limits) => limits.grants.get(paid)),
        Effect.provide(boot()),
      );
      assert.deepEqual(grant, { capCredits: 3000, spentCredits: 380, remainingCredits: 2620 });
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  });

  it.effect.each([
    { name: "spends for a delegate of an allowed thread", threadId: delegate, refused: undefined },
    { name: "refuses a fork of an allowed thread", threadId: fork, refused: "out_of_scope" },
  ] as const)("a turn on credits $name", ({ threadId, refused }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const refusal = yield* AccountRouting.AccountRouting.use((routing) =>
        routing.creditRefusal({ threadId, instanceId: paid, model }),
      ).pipe(
        Effect.provide(
          routingLayer({
            optedIn: [paid],
            reading: yield* Ref.make(codexAccount(paid)),
            allowance: scopedCap,
          }),
        ),
      );
      assert.equal(refusal?.credits, refused);
    }),
  );

  it.effect.each([
    {
      name: "reads an account again when its reading is older than two minutes",
      checkedAt: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "reads the plan when a stream advanced only the balance",
      checkedAt: "2026-11-03T11:59:00.000Z",
      planRead: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "reads the balance when only another window was reported",
      checkedAt: "2026-11-03T11:59:00.000Z",
      balanceRead: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "refreshes a retained applicable window even if the account read is recent",
      checkedAt: "2026-11-03T11:59:00.000Z",
      allowanceRead: "2026-11-03T11:00:00.000Z",
      expected: { credits: "not_enabled", reads: 1 },
    },
    {
      name: "cannot spend against old evidence when refresh returns the same reading",
      checkedAt: "2026-11-03T11:00:00.000Z",
      refreshUnavailable: true,
      expected: { credits: "unverified", reads: 1 },
    },
    ...["apiKey", "amazonBedrock", "chatgpt"].map((authType) => ({
      name: `leaves a pinned metered ${authType} account to its payer despite stale subscription telemetry`,
      checkedAt: "2026-11-03T11:00:00.000Z",
      meteredAuth: authType,
      refreshUnavailable: true,
      expected: { credits: undefined, reads: 0 },
    })),
    {
      name: "judges a recent reading as it stands",
      checkedAt: "2026-11-03T11:59:00.000Z",
      expected: { credits: undefined, reads: 0 },
    },
  ] as const)("a turn that could spend credits $name", (row) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reads = yield* Ref.make(0);
      const { checkedAt, expected } = row;
      const before = codexAccount(paid, { weeklyUsed: 30, checkedAt });
      const mixed = {
        ...before,
        ...("meteredAuth" in row
          ? {
              auth: {
                status: "authenticated" as const,
                funding: "metered" as const,
                type: row.meteredAuth,
              },
            }
          : {}),
        usageLimits: {
          ...before.usageLimits!,
          ...("planRead" in row
            ? { accountReadAt: row.planRead, creditsObservedAt: checkedAt }
            : {}),
          ...("balanceRead" in row ? { creditsObservedAt: row.balanceRead } : {}),
          ...("allowanceRead" in row
            ? {
                windows: before.usageLimits!.windows.map((window) =>
                  window.kind === "weekly" ? { ...window, observedAt: row.allowanceRead } : window,
                ),
              }
            : {}),
        },
      };
      const layer = routingLayer({
        optedIn: [],
        reading: yield* Ref.make<ServerProvider>(mixed),
        fresh: { reading: "refreshUnavailable" in row ? mixed : codexAccount(paid), reads },
      });
      const refusal = yield* AccountRouting.AccountRouting.use((routing) =>
        routing.creditRefusal({ threadId: allowed, instanceId: paid, model }),
      ).pipe(Effect.provide(layer));
      assert.deepEqual({ credits: refusal?.credits, reads: yield* Ref.get(reads) }, expected);
    }),
  );

  it.effect("admits a plan with room as soon as its full read completes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const started = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const reads = yield* Ref.make(0);
      const layer = routingLayer({
        optedIn: [],
        reading: yield* Ref.make(codexAccount(paid, { checkedAt: "2026-11-03T11:00:00.000Z" })),
        fresh: {
          reads,
          wait: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finished))),
          reading: codexAccount(paid, { weeklyUsed: 30, checkedAt: "2026-11-03T12:00:00.001Z" }),
        },
      });
      const admission = yield* AccountRouting.AccountRouting.use((routing) =>
        routing.creditRefusal({ threadId: allowed, instanceId: paid, model }),
      ).pipe(Effect.provide(layer), Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(1);
      yield* Deferred.succeed(finished, undefined);
      assert.isNull(yield* Fiber.join(admission));
      assert.equal(yield* Ref.get(reads), 1);
    }),
  );

  const runUnderway = (threadId: ThreadId, instanceId: ProviderInstanceId): OrchestrationV2Run => ({
    id: RunId.make(`run:${threadId}`),
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${threadId}`),
    rootNodeId: NodeId.make(`node:${threadId}`),
    activeAttemptId: null,
    status: "running",
    requestedAt: DateTime.makeUnsafe(nowMs),
    startedAt: DateTime.makeUnsafe(nowMs),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });

  it.effect.each([
    {
      name: "stops a turn once its spending reaches the cap",
      optedIn: [paid],
      allowance: { capCredits: 5 },
      readings: [{ balance: "25.00" }, { balance: "20.00" }],
      expected: { stopped: ["cap_reached"], reads: 1 },
    },
    {
      name: "keeps a turn whose spending is within the cap",
      optedIn: [paid],
      allowance: { capCredits: 5 },
      readings: [{ balance: "25.00" }, { balance: "22.00" }],
      expected: { stopped: [], reads: 1 },
    },
    {
      name: "stops a turn whose plan ran out while spending credits is off",
      optedIn: [],
      readings: [{ weeklyUsed: 30 }, {}],
      expected: { stopped: ["not_enabled"], reads: 1 },
    },
    {
      name: "stops a turn of a thread the allowance leaves out",
      optedIn: [paid],
      allowance: scopedCap,
      threadId: other,
      readings: [{}, { balance: "24.00" }],
      expected: { stopped: ["out_of_scope"], reads: 1 },
    },
    {
      name: "looks up no runs while the plan has room",
      optedIn: [],
      readings: [{ weeklyUsed: 30 }, { weeklyUsed: 40 }],
      expected: { stopped: [], reads: 0 },
    },
  ] as const)("a turn underway on credits: $name", ({ optedIn, readings, expected, ...input }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const reading = yield* Ref.make(codexAccount(paid, readings[0]));
      const reads = yield* Ref.make(0);
      const layer = routingLayer({
        optedIn,
        reading,
        ...("allowance" in input ? { allowance: input.allowance } : {}),
        underway: {
          runs: [
            runUnderway("threadId" in input ? input.threadId : allowed, paid),
            runUnderway(delegate, spare),
          ],
          reads,
        },
      });
      const overruns = yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        yield* Ref.set(reading, codexAccount(paid, readings[1]));
        return yield* routing.creditOverruns;
      }).pipe(Effect.provide(layer));
      const actual: { readonly stopped: ReadonlyArray<string>; readonly reads: number } = {
        stopped: overruns.map((overrun) => overrun.refusal.credits),
        reads: yield* Ref.get(reads),
      };
      assert.deepEqual(actual, expected);
    }),
  );
});

describe("MCP sign-ins in the layer", () => {
  const needsSignIn: ProviderMcpServer = {
    name: THREADPAGE,
    status: "needsAuth",
    origin: "config",
    canSignIn: true,
    canSignOut: false,
    removable: false,
  };
  const makeHarness = (
    options: {
      readonly billingPriority?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const reads = yield* Ref.make<ReadonlyArray<string>>([]);
      const read = (kind: string, instanceId: ProviderInstanceId) =>
        Ref.update(reads, (done) => [...done, `${kind}:${instanceId}`]);
      const servers = (instanceId: ProviderInstanceId): ReadonlyArray<ProviderMcpServer> =>
        instanceId === third ? [needsSignIn] : [];
      const layer = AccountRouting.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderMcp.ProviderMcp)({
              discover: (instanceId) =>
                read("discover", instanceId).pipe(Effect.as(Option.some(servers(instanceId)))),
              listLoaded: (instanceId) =>
                read("loaded", instanceId).pipe(Effect.as(Option.some(servers(instanceId)))),
            }),
            ServerSettings.layerTest({
              ...settings([primary, second, third]),
              failoverLimitedThreads: !options.billingPriority,
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider(
                  primary,
                  options.billingPriority
                    ? {
                        billingKind: "payPerUse",
                        payPerUse: {
                          linkedPlanInstanceId: ProviderInstanceId.make("claude_plan"),
                          grantUsd: 50,
                          meteringStartedAt: "2026-09-01T00:00:00.000Z",
                          unpricedUsage: false,
                          cycleStart: "2026-09-01T00:00:00.000Z",
                          cycleEnd: "2026-12-01T00:00:00.000Z",
                          estimatedRemainingUsd: 48,
                          balanceState: "available",
                          checkedAt: "2026-11-03T11:59:00.000Z",
                          spendUsd: 0,
                          spendSource: "metered",
                        },
                      }
                    : {},
                ),
                provider(second),
                provider(third),
              ]),
            }),
          ),
        ),
      );
      return { reads, layer };
    });
  const harness = makeHarness();

  it.effect("routes a pay-per-use provider's turn from loaded MCP lists", () =>
    Effect.gen(function* () {
      const { reads, layer } = yield* makeHarness({ billingPriority: true });
      const route = (instanceId: ProviderInstanceId) =>
        Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          return yield* routing.route({
            selection: { ...opus, instanceId },
            projectId,
            currentInstanceId: third,
          });
        }).pipe(Effect.provide(layer));
      // A named plan account stays without reading anything.
      assert.equal((yield* route(third)).instanceId, third);
      assert.deepEqual(yield* Ref.get(reads), []);
      assert.equal((yield* route(primary)).instanceId, second);
      assert.deepEqual(
        (yield* Ref.get(reads)).filter((read) => !read.startsWith("loaded:")),
        [],
      );
    }),
  );

  it.effect("lists the servers of a launch's accounts, and says it moved for a sign-in", () =>
    Effect.gen(function* () {
      const { reads, layer } = yield* harness;
      const launched = yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        return yield* routing.failoverLaunch({
          selection: { instanceId: third, model: "claude-opus-5-5" },
          projectId,
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(launched, {
        selection: { instanceId: primary, model: "claude-opus-5-5" },
        failover: { reason: "mcpSignIn", mcpServers: [THREADPAGE] },
      });
      assert.deepEqual(
        (yield* Ref.get(reads)).filter((read) => !read.startsWith("discover:")),
        [],
      );
    }),
  );
  it.effect("says which servers each account with room must sign in to", () =>
    Effect.gen(function* () {
      const { layer } = yield* harness;
      const accounts = yield* Effect.gen(function* () {
        const routing = yield* AccountRouting.AccountRouting;
        return yield* routing.accountsWithRoom({
          driver: claude,
          projectId,
          model: "claude-opus-5-5",
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        accounts.map((account) => [account.instanceId, account.mcpSignInsNeeded]),
        [
          [primary, []],
          [second, []],
          [third, [THREADPAGE]],
        ],
      );
    }),
  );

  it.effect(
    "skips an account whose usage_limit refusal was recorded silently in SQLite without a visible error item",
    () =>
      Effect.gen(function* () {
        const dbLayer = ProjectionStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const routingLayer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              dbLayer,
              ServerSettings.layerTest(settings([primary, second, third])),
              Layer.mock(ProviderMcp.ProviderMcp)({
                discover: () => Effect.succeedSome([]),
                listLoaded: () => Effect.succeedSome([]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(primary),
                  provider(second),
                  provider(third),
                ]),
              }),
            ),
          ),
        );
        const fullLayer = Layer.mergeAll(dbLayer, routingLayer);
        const result = yield* Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const routing = yield* AccountRouting.AccountRouting;
          const refusedAt = yield* DateTime.now;
          yield* store.recordUsageLimitRefusal({
            providerInstanceId: primary,
            refusedAt,
            resetAt: DateTime.formatIso(DateTime.add(refusedAt, { hours: 2 })),
            code: "usage_limit_reached",
          });
          const withRoom = yield* routing.accountsWithRoom({
            driver: claude,
            projectId,
            model: "claude-opus-5-5",
          });
          return withRoom.map((candidate) => candidate.instanceId);
        }).pipe(Effect.provide(fullLayer));

        assert.deepEqual(result, [second, third]);
      }),
  );

  it("cools down an account briefly after an OAuth refresh failure and fails scheduled launches over without signing it out", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const codexMain = ProviderInstanceId.make("codex");
    const codexBackup = ProviderInstanceId.make("codex_backup");
    const codexAccount = (instanceId: ProviderInstanceId): ServerProvider => ({
      ...provider(instanceId),
      instanceId,
      driver: codexDriver,
      auth: { status: "authenticated", subscriptionSharing: true },
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          aliases: [],
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const claudeFallback = provider(primary);
    const routingSettings = {
      ...settings([codexMain, codexBackup, primary]),
      providerInstances: {
        [codexMain]: { driver: codexDriver, enabled: true },
        [codexBackup]: { driver: codexDriver, enabled: true },
        [primary]: { driver: claude, enabled: true },
      },
      providerInstanceFailoverOrder: [codexMain, codexBackup, primary],
    };
    const refreshRefusal = new Map([
      [
        codexMain,
        [
          {
            resetAt: null,
            refusedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000)),
            authRefreshFailure: true as const,
          },
        ],
      ],
    ]);
    const selection: ModelSelection = { instanceId: codexMain, model: "gpt-5.4" };
    const fallback: ModelSelection = { instanceId: primary, model: "claude-opus-5-5" };

    // With another same-provider account available, consecutive scheduled launches skip codexMain.
    const sameProviderRoute = failoverLimitedLaunch({
      settings: routingSettings,
      providers: [codexAccount(codexMain), codexAccount(codexBackup), claudeFallback],
      recordedLimits: refreshRefusal,
      mcpSignInsNeeded: new Map(),
      nowMs,
      projectId,
      selection,
      scheduled: true,
      fallbackModelSelections: [fallback],
    });
    assert.equal(sameProviderRoute.selection.instanceId, codexBackup);

    // With no same-provider alternate available, launches move to cross-provider fallbackModelSelections.
    const crossProviderRoute = failoverLimitedLaunch({
      settings: routingSettings,
      providers: [codexAccount(codexMain), claudeFallback],
      recordedLimits: refreshRefusal,
      mcpSignInsNeeded: new Map(),
      nowMs,
      projectId,
      selection,
      scheduled: true,
      fallbackModelSelections: [fallback],
    });
    assert.equal(crossProviderRoute.selection.instanceId, primary);
    assert.equal(crossProviderRoute.selection.model, "claude-opus-5-5");

    // Once the short 5-minute cooldown expires, codexMain resumes taking launches without re-auth.
    const afterCooldownRoute = failoverLimitedLaunch({
      settings: routingSettings,
      providers: [codexAccount(codexMain), codexAccount(codexBackup), claudeFallback],
      recordedLimits: refreshRefusal,
      mcpSignInsNeeded: new Map(),
      nowMs: nowMs - 60_000 + AUTH_REFRESH_FAILURE_COOLDOWN_MS + 1,
      projectId,
      selection,
      scheduled: true,
      fallbackModelSelections: [fallback],
    });
    assert.equal(afterCooldownRoute.selection.instanceId, codexMain);
    assert.isNull(afterCooldownRoute.failover);
  });

  it.effect(
    "applies short SQLite backoff for auth_refresh_failed refusals without surfacing a usage-limit hold",
    () =>
      Effect.gen(function* () {
        const dbLayer = ProjectionStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
        );
        const routingLayer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              dbLayer,
              ServerSettings.layerTest(settings([primary, second])),
              Layer.mock(ProviderMcp.ProviderMcp)({
                discover: () => Effect.succeedSome([]),
                listLoaded: () => Effect.succeedSome([]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider(primary), provider(second)]),
              }),
            ),
          ),
        );
        const fullLayer = Layer.mergeAll(dbLayer, routingLayer);
        const result = yield* Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const routing = yield* AccountRouting.AccountRouting;
          const refusedAt = yield* DateTime.now;
          yield* store.recordUsageLimitRefusal({
            providerInstanceId: primary,
            refusedAt,
            resetAt: DateTime.formatIso(
              DateTime.add(refusedAt, { milliseconds: AUTH_REFRESH_FAILURE_COOLDOWN_MS }),
            ),
            code: AUTH_REFRESH_FAILED_FAILURE_CODE,
          });
          const duringCooldown = (yield* routing.accountsWithRoom({
            driver: claude,
            projectId,
            model: "claude-opus-5-5",
          })).map((candidate) => candidate.instanceId);
          const holds = yield* routing.holds;
          yield* TestClock.adjust(AUTH_REFRESH_FAILURE_COOLDOWN_MS + 1000);
          const afterCooldown = (yield* routing.accountsWithRoom({
            driver: claude,
            projectId,
            model: "claude-opus-5-5",
          })).map((candidate) => candidate.instanceId);
          return { duringCooldown, holds, afterCooldown };
        }).pipe(Effect.provide(fullLayer));

        assert.deepEqual(result.duringCooldown, [second]);
        assert.deepEqual(result.holds, []);
        assert.deepEqual(result.afterCooldown, [primary, second]);
      }),
  );
});

describe("soft-drain avoidance and headroom spreading", () => {
  const sessionResetsAt = "2026-11-03T16:00:00.000Z";
  const weeklyResetsAt = "2026-11-08T00:00:00.000Z";

  const withUsage = (
    instanceId: ProviderInstanceId,
    windows: ReadonlyArray<{
      readonly id: string;
      readonly kind: "session" | "weekly";
      readonly usedPercent: number;
      readonly resetsAt?: string;
    }>,
    overrides: Partial<ServerProvider> = {},
  ) =>
    provider(instanceId, {
      usageLimits: {
        checkedAt: "2026-11-03T11:59:00.000Z",
        windows: windows.map((window) => ({
          id: window.id,
          kind: window.kind,
          label: window.id,
          usedPercent: window.usedPercent,
          resetsAt:
            window.resetsAt ?? (window.kind === "weekly" ? weeklyResetsAt : sessionResetsAt),
        })),
      },
      ...overrides,
    });

  const session = (usedPercent: number, resetsAt = sessionResetsAt) => ({
    id: "5h",
    kind: "session" as const,
    usedPercent,
    resetsAt,
  });

  const weekly = (usedPercent: number, resetsAt = weeklyResetsAt, id = "seven_day") => ({
    id,
    kind: "weekly" as const,
    usedPercent,
    resetsAt,
  });

  it("avoids soft-draining accounts on new threads even when earlier in saved failover order", () => {
    const providers = [
      withUsage(primary, [session(90), weekly(30)]),
      withUsage(second, [session(20), weekly(93)]),
      withUsage(third, [session(55), weekly(40)]),
    ];
    const base = {
      projectId,
      providers,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({ ...base, driver: claude, model: "claude-opus-5-5" }).map(
        (account) => account.instanceId,
      ),
      [third, primary, second],
    );
  });

  it("applies model-scoped soft-drain only to the affected model", () => {
    const models = [
      ...provider(primary).models,
      {
        slug: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        isCustom: false,
        capabilities: null,
      },
    ];
    const providers = [
      withUsage(primary, [session(25), weekly(94, weeklyResetsAt, "seven_day_opus")], { models }),
      withUsage(second, [session(45), weekly(45)], { models }),
    ];
    const base = {
      projectId,
      driver: claude,
      providers,
      settings: settings([primary, second]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({ ...base, model: "claude-opus-5-5" }).map((account) => account.instanceId),
      [second, primary],
    );
    assert.deepEqual(
      accountsWithRoom({ ...base, model: "claude-sonnet-5-5" }).map(
        (account) => account.instanceId,
      ),
      [primary, second],
    );
  });

  it("spreads new threads across healthy accounts by remaining headroom, breaking ties by reset then saved order", () => {
    const spreadProviders = [
      withUsage(primary, [session(70), weekly(30)]),
      withUsage(second, [session(40), weekly(35)]),
      withUsage(third, [session(15), weekly(20)]),
    ];
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: spreadProviders,
      }).map((account) => account.instanceId),
      [third, second, primary],
    );

    // Tied headroom breaks by soonest weekly reset (compareAccountsByHeadroom semantics).
    const resetTieProviders = [
      withUsage(primary, [weekly(40, "2026-11-09T00:00:00.000Z")]),
      withUsage(second, [weekly(40, "2026-11-05T00:00:00.000Z")]),
      withUsage(third, [weekly(40, "2026-11-07T00:00:00.000Z")]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: resetTieProviders,
      }).map((account) => account.instanceId),
      [second, third, primary],
    );

    // Full ties (equal headroom & reset, or missing usage windows) preserve saved failover order.
    const fullTieProviders = [
      withUsage(third, [weekly(40, weeklyResetsAt)]),
      withUsage(second, [weekly(40, weeklyResetsAt)]),
      withUsage(primary, [weekly(40, weeklyResetsAt)]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: fullTieProviders,
      }).map((account) => account.instanceId),
      [primary, second, third],
    );
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: [provider(third), provider(second), provider(primary)],
      }).map((account) => account.instanceId),
      [primary, second, third],
    );
  });

  it("still picks a runnable account when every eligible account is soft-draining", () => {
    const allDraining = [
      withUsage(primary, [session(96)]),
      withUsage(second, [session(90)]),
      withUsage(third, [session(94)]),
    ];
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: allDraining,
      }).map((account) => account.instanceId),
      [second, third, primary],
    );

    // Tied soft-draining accounts fall back to saved order.
    const tiedDraining = [
      withUsage(third, [session(92)]),
      withUsage(primary, [session(92)]),
      withUsage(second, [session(92)]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        driver: claude,
        model: "claude-opus-5-5",
        providers: tiedDraining,
      }).map((account) => account.instanceId),
      [primary, second, third],
    );
  });

  it("avoids soft-draining accounts on scheduled runs, then prefers earliest weekly reset, headroom, and saved order", () => {
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      driver: claude,
      model: "claude-opus-5-5",
      nowMs,
      preferEarliestReset: true,
    };

    // Soft-draining primary resets earliest, but scheduled run avoids it and picks earliest healthy reset (third).
    assert.equal(
      accountsWithRoom({
        ...base,
        providers: [
          withUsage(primary, [weekly(93, "2026-11-04T00:00:00.000Z")]),
          withUsage(second, [weekly(20, "2026-11-08T00:00:00.000Z")]),
          withUsage(third, [weekly(50, "2026-11-06T00:00:00.000Z")]),
        ],
      })[0]?.instanceId,
      third,
    );

    // Equal weekly reset breaks ties by remaining headroom.
    assert.equal(
      accountsWithRoom({
        ...base,
        providers: [
          withUsage(primary, [weekly(60, "2026-11-05T00:00:00.000Z")]),
          withUsage(second, [weekly(20, "2026-11-05T00:00:00.000Z")]),
          withUsage(third, [weekly(45, "2026-11-05T00:00:00.000Z")]),
        ],
      })[0]?.instanceId,
      second,
    );

    // Equal weekly reset and headroom breaks ties by saved order.
    assert.equal(
      accountsWithRoom({
        ...base,
        providers: [
          withUsage(third, [weekly(40, "2026-11-05T00:00:00.000Z")]),
          withUsage(second, [weekly(40, "2026-11-05T00:00:00.000Z")]),
          withUsage(primary, [weekly(40, "2026-11-05T00:00:00.000Z")]),
        ],
      })[0]?.instanceId,
      primary,
    );
  });

  it("preserves plan-usage precedence over prepaid credits and metered/API-key accounts, and MCP sign-in precedence", () => {
    // 1. Subscription plan account (40% used or even 95% soft-draining) beats metered/API-key accounts (no windows / 100% headroom).
    const apiKeyAccount = provider(primary, {
      auth: { status: "authenticated", type: "apiKey" },
    });
    const meteredAccount = provider(second, {
      auth: { status: "authenticated", funding: "metered" },
    });
    const planUsed40 = withUsage(third, [session(40), weekly(40)], {
      auth: { status: "authenticated", funding: "included" },
    });
    const meteredBase = {
      projectId,
      providers: [apiKeyAccount, meteredAccount, planUsed40],
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    assert.deepEqual(
      accountsWithRoom({ ...meteredBase, driver: claude, model: "claude-opus-5-5" }).map(
        (account) => account.instanceId,
      ),
      [third],
    );
    assert.deepEqual(
      accountsWithRoom({
        ...meteredBase,
        driver: claude,
        model: "claude-opus-5-5",
        funding: "verified",
      }).map((account) => account.instanceId),
      [third],
    );

    // Even when the subscription plan account is soft-draining (95%), it still beats an API-key account.
    const planSoftDraining = withUsage(third, [session(95), weekly(50)], {
      auth: { status: "authenticated", funding: "included" },
    });
    assert.deepEqual(
      accountsWithRoom({
        ...meteredBase,
        driver: claude,
        model: "claude-opus-5-5",
        providers: [apiKeyAccount, planSoftDraining],
      }).map((account) => account.instanceId),
      [third],
    );

    // 2. Plan usage (even soft-draining at 95%) beats Codex prepaid credits (onCredits === true).
    const codexDriver = ProviderDriverKind.make("codex");
    const codexPaid = ProviderInstanceId.make("codex_paid_precedence");
    const codexDraining = ProviderInstanceId.make("codex_draining_precedence");
    const codexHealthy = ProviderInstanceId.make("codex_healthy_precedence");
    const codexModel = "gpt-5.5";
    const epochSeconds = (iso: string) => Date.parse(iso) / 1000;
    const makeCodex = (instanceId: ProviderInstanceId, primaryUsed: number, weeklyUsed: number) =>
      provider(instanceId, {
        driver: codexDriver,
        auth: { status: "authenticated", type: "chatgpt", funding: "included" },
        models: [{ ...provider(primary).models[0]!, slug: codexModel, aliases: [] }],
        usageLimits: codexRateLimitsToLimits({
          checkedAt: "2026-11-03T11:59:00.000Z",
          read: {
            rateLimits: {
              planType: "plus",
              primary: {
                usedPercent: primaryUsed,
                windowDurationMins: 300,
                resetsAt: epochSeconds(sessionResetsAt),
              },
              secondary: {
                usedPercent: weeklyUsed,
                windowDurationMins: 10_080,
                resetsAt: epochSeconds(weeklyResetsAt),
              },
              credits: { balance: "25.00", hasCredits: true, unlimited: false },
            },
            ordinaryUsageAllowed: weeklyUsed < 100 && primaryUsed < 100,
          },
        }),
      });
    const codexSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexPaid]: { driver: codexDriver, config: { spendCredits: { capCredits: 3000 } } },
        [codexDraining]: { driver: codexDriver },
        [codexHealthy]: { driver: codexDriver },
      },
      providerInstanceFailoverOrder: [codexPaid, codexDraining, codexHealthy],
      failoverLimitedThreads: true,
    };
    const codexContext = {
      projectId,
      settings: codexSettings,
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      creditAccess: {
        spent: new Map([[codexPaid, 0]]),
        requesters: [],
      },
    };
    // Plan-usage soft-draining still beats prepaid credits.
    assert.deepEqual(
      accountsWithRoom({
        ...codexContext,
        driver: codexDriver,
        model: codexModel,
        providers: [makeCodex(codexPaid, 10, 100), makeCodex(codexDraining, 95, 50)],
      }).map(({ instanceId, onCredits }) => ({ instanceId, onCredits })),
      [
        { instanceId: codexDraining, onCredits: false },
        { instanceId: codexPaid, onCredits: true },
      ],
    );

    // 3. Signed-in MCP (even soft-draining at 93%) beats pending MCP sign-in (even at 10% used),
    // and within accounts needing sign-in, healthy/higher-headroom accounts still rank ahead.
    const mcpProviders = [
      withUsage(primary, [session(10)]),
      withUsage(second, [session(93)]),
      withUsage(third, [session(94)]),
    ];
    assert.deepEqual(
      accountsWithRoom({
        projectId,
        driver: claude,
        model: "claude-opus-5-5",
        providers: mcpProviders,
        settings: settings([primary, second, third]),
        recordedLimits: new Map(),
        mcpSignInsNeeded: signIns([primary, third]),
        nowMs,
      }).map((account) => account.instanceId),
      [second, primary, third],
    );
  });

  it("avoids soft-draining targets and picks highest headroom on limit failover while keeping soft-draining pinned launches put", () => {
    const pinned: ModelSelection = { instanceId: third, model: "claude-opus-5-5" };
    const base = {
      projectId,
      settings: settings([primary, second, third]),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    // Pinned account that is merely soft-draining (93% < 100%) stays put.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...base,
        selection: pinned,
        recordedLimits: new Map(),
        providers: [
          withUsage(primary, [session(10)]),
          withUsage(second, [session(20)]),
          withUsage(third, [session(93)]),
        ],
      }),
      { selection: pinned, failover: null },
    );

    // Hard-limited pinned account avoids soft-draining primary and picks healthy second.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...base,
        selection: pinned,
        recordedLimits: new Map(),
        providers: [
          withUsage(primary, [session(92)]),
          withUsage(second, [session(35)]),
          withUsage(third, [session(100)]),
        ],
      }),
      {
        selection: { ...pinned, instanceId: second },
        failover: { reason: "usageLimit" },
      },
    );

    // Hard-limited pinned account picks highest-headroom healthy target over earlier saved order.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...base,
        selection: pinned,
        recordedLimits: new Map(),
        providers: [
          withUsage(primary, [session(65)]),
          withUsage(second, [session(15)]),
          withUsage(third, [session(100)]),
        ],
      }),
      {
        selection: { ...pinned, instanceId: second },
        failover: { reason: "usageLimit" },
      },
    );

    // Cross-provider failover avoids soft-draining accounts on the alternate provider.
    const codexDriver = ProviderDriverKind.make("codex");
    const codexDraining = ProviderInstanceId.make("codex_alt_draining");
    const codexHealthy = ProviderInstanceId.make("codex_alt_healthy");
    const codexModel = DEFAULT_MODEL;
    const codexModels = [{ ...provider(primary).models[0]!, slug: codexModel, aliases: [] }];
    assert.deepEqual(
      failoverLimitedLaunch({
        projectId,
        selection: { instanceId: primary, model: "claude-opus-5-5" },
        mcpSignInsNeeded: signIns(),
        recordedLimits: new Map(),
        nowMs,
        providers: [
          withUsage(primary, [session(100)]),
          withUsage(codexDraining, [session(94)], { driver: codexDriver, models: codexModels }),
          withUsage(codexHealthy, [session(25)], { driver: codexDriver, models: codexModels }),
        ],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [primary]: { driver: claude },
            [codexDraining]: { driver: codexDriver },
            [codexHealthy]: { driver: codexDriver },
          },
          providerInstanceFailoverOrder: [primary, codexDraining, codexHealthy],
          failoverLimitedThreads: true,
        },
      }),
      {
        selection: { instanceId: codexHealthy, model: codexModel },
        failover: { reason: "usageLimit", crossProviderFrom: primary },
      },
    );
  });

  it("ranks known-healthy accounts ahead of unread accounts and unread ahead of soft-draining", () => {
    const base = {
      projectId,
      driver: claude,
      model: "claude-opus-5-5",
      settings: settings([primary, second, third]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    // Account with no usage reading does not jump ahead of a known-healthy account (20% used),
    // but still ranks ahead of a known soft-draining account (92% used).
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        providers: [
          provider(primary),
          withUsage(second, [session(20)]),
          withUsage(third, [session(92)]),
        ],
      }).map((account) => account.instanceId),
      [second, primary, third],
    );

    // A reset in the future doesn't make a reading from a badly skewed clock usable.
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        providers: [
          provider(primary, {
            usageLimits: {
              checkedAt: "2026-11-03T12:02:00.001Z",
              windows: [{ ...session(80), label: "Session" }],
            },
          }),
          withUsage(second, [session(20)]),
          withUsage(third, [session(92)]),
        ],
      }).map((account) => account.instanceId),
      [second, primary, third],
    );

    // Expired or non-applicable windows count as unread rather than 100%-headroom known-healthy.
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        providers: [
          withUsage(primary, [
            {
              id: "5h",
              kind: "session",
              usedPercent: 10,
              resetsAt: "2026-11-03T11:00:00.000Z",
            },
          ]),
          withUsage(second, [
            {
              id: "seven_day_fable",
              kind: "weekly",
              usedPercent: 15,
              resetsAt: weeklyResetsAt,
            },
          ]),
          withUsage(third, [session(40)]),
        ],
      }).map((account) => account.instanceId),
      [third, primary, second],
    );

    // When no account has a live usage reading, saved failover order is preserved.
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        providers: [provider(third), provider(primary), provider(second)],
        settings: settings([second, third, primary]),
      }).map((account) => account.instanceId),
      [second, third, primary],
    );

    // Scheduled runs also keep known-healthy > unread > soft-draining.
    assert.deepEqual(
      accountsWithRoom({
        ...base,
        preferEarliestReset: true,
        providers: [
          provider(primary),
          withUsage(second, [weekly(93, "2026-11-04T00:00:00.000Z")]),
          withUsage(third, [weekly(30, "2026-11-08T00:00:00.000Z")]),
        ],
      }).map((account) => account.instanceId),
      [third, primary, second],
    );
  });
});

describe("Operator Quota Firewall (allowBackground: false)", () => {
  const reserved = ProviderInstanceId.make("claude_reserved");
  const reservedSettings = (): ServerSettingsValue => ({
    ...settings([primary, second, reserved]),
    providerInstances: {
      [primary]: { driver: claude, enabled: true },
      [second]: { driver: claude, enabled: true },
      [reserved]: { driver: claude, enabled: true, allowBackground: false },
    },
    failoverLimitedThreads: true,
  });

  it("never fails over onto an allowBackground: false instance even when all background accounts are limited", () => {
    const limited = new Map([
      [primary, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]],
      [second, [{ resetAt: null, refusedAt: "2026-11-03T11:00:00Z" }]],
    ]);
    const providers = [provider(primary), provider(second), provider(reserved)];
    const ctx = {
      projectId,
      providers,
      settings: reservedSettings(),
      recordedLimits: limited,
      mcpSignInsNeeded: signIns(),
      nowMs,
    };

    // Failover from limited primary skips reserved even when second is also limited.
    assert.deepEqual(
      failoverLimitedLaunch({
        ...ctx,
        selection: { instanceId: primary, model: "claude-opus-5-5" },
      }),
      { selection: { instanceId: primary, model: "claude-opus-5-5" }, failover: null },
    );
    assert.deepEqual(
      accountsWithRoom({ ...ctx, driver: claude, model: "claude-opus-5-5", background: true }).map(
        (account) => account.instanceId,
      ),
      [],
    );
  });

  it("moves a background failover off an allowBackground: false instance when failoverLimitedThreads is off", () => {
    const baseSettings = { ...reservedSettings(), failoverLimitedThreads: false };
    const result = failoverLimitedLaunch({
      projectId,
      selection: { instanceId: reserved, model: "claude-opus-5-5" },
      providers: [provider(primary), provider(reserved)],
      settings: baseSettings,
      recordedLimits: new Map(),
      mcpSignInsNeeded: signIns(),
      nowMs,
      background: true,
    });
    assert.equal(result.selection.instanceId, primary);
    assert.deepEqual(result.failover, { reason: "usageLimit" });
  });

  it("counts an allowBackground: false instance as room for interactive chats", () => {
    const providers = [provider(primary), provider(reserved)];
    assert.deepEqual(
      accountsWithRoom({
        projectId,
        driver: claude,
        model: "claude-opus-5-5",
        providers,
        settings: reservedSettings(),
        recordedLimits: new Map(),
        mcpSignInsNeeded: signIns(),
        nowMs,
      }).map((account) => account.instanceId),
      [primary, reserved],
    );
  });

  it.effect(
    "scheduledRunBlock never counts allowBackground: false room for scheduled runs or delegates",
    () =>
      Effect.gen(function* () {
        const limited = new Map([
          [
            primary,
            [{ resetAt: "2026-11-03T18:00:00.000Z", refusedAt: "2026-11-03T11:00:00.000Z" }],
          ],
        ]);
        const layerWithLimits = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(reservedSettings()),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(limited),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider(primary), provider(reserved)]),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          // Pinned scheduled run targeting reserved still blocks when the only background account (primary) is limited.
          const pinnedBlock = yield* routing.scheduledRunBlock({
            selection: { instanceId: reserved, model: "claude-opus-5-5" },
            projectId,
            delegates: [],
          });
          assert.deepEqual(pinnedBlock, {
            driver: claude,
            until: "2026-11-03T18:00:00.000Z",
            accounts: [primary],
          });

          // Delegate check also ignores reserved's room.
          const delegateBlock = yield* routing.scheduledRunBlock({
            selection: null,
            projectId,
            delegates: [claude],
          });
          assert.deepEqual(delegateBlock, {
            driver: claude,
            until: "2026-11-03T18:00:00.000Z",
            accounts: [primary],
          });
        }).pipe(Effect.provide(layerWithLimits));

        // When a healthy background account exists and failover is allowed, scheduledRunBlock is null (dispatch moves onto primary).
        const layerHealthy = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest(reservedSettings()),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider(primary), provider(reserved)]),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const unblocked = yield* routing.scheduledRunBlock({
            selection: { instanceId: reserved, model: "claude-opus-5-5" },
            projectId,
            delegates: [],
          });
          assert.equal(unblocked, null);
        }).pipe(Effect.provide(layerHealthy));
      }),
  );
});

describe("startedAutoRoute and autoLimitFailoverTarget", () => {
  const limitedUntil = "2026-11-03T18:00:00.000Z";
  const limitedReading = {
    checkedAt: "2026-11-03T11:59:00.000Z",
    windows: [
      {
        id: "weekly",
        kind: "weekly" as const,
        label: "Weekly",
        usedPercent: 100,
        resetsAt: limitedUntil,
      },
    ],
  };
  const healthyReading = {
    checkedAt: "2026-11-03T11:59:00.000Z",
    windows: [
      {
        id: "weekly",
        kind: "weekly" as const,
        label: "Weekly",
        usedPercent: 15,
        resetsAt: limitedUntil,
      },
    ],
  };

  it("stays on the current account while it has plan room, moves within the provider when limited, and requests reroute when every account of the provider is limited", () => {
    const base = {
      settings: settings([primary, second]),
      recordedLimits: new Map(),
      mcpSignInsNeeded: new Map(),
      nowMs,
      projectId,
      selection: { instanceId: primary, model: "claude-opus-5-5", quotaAwareAuto: true },
    };

    assert.deepEqual(
      startedAutoRoute({
        ...base,
        providers: [
          provider(primary, { usageLimits: healthyReading }),
          provider(second, { usageLimits: healthyReading }),
        ],
      }),
      { kind: "stay", selection: { instanceId: primary, model: "claude-opus-5-5" } },
    );

    assert.deepEqual(
      startedAutoRoute({
        ...base,
        providers: [
          provider(primary, { usageLimits: limitedReading }),
          provider(second, { usageLimits: healthyReading }),
        ],
      }),
      { kind: "same_provider", selection: { instanceId: second, model: "claude-opus-5-5" } },
    );

    assert.deepEqual(
      startedAutoRoute({
        ...base,
        providers: [
          provider(primary, { usageLimits: limitedReading }),
          provider(second, { usageLimits: limitedReading }),
        ],
      }),
      { kind: "reroute" },
    );
  });

  it("skips pay-per-use accounts and respects runtimeMode during cross-provider Auto limit failover", () => {
    const codexId = ProviderInstanceId.make("codex_plan");
    const apiId = ProviderInstanceId.make("claude_api");
    const codexAccount = provider(codexId, {
      driver: ProviderDriverKind.make("codex"),
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "GPT-6.2 Astra",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [{ id: "xhigh", label: "Extra high" }],
              },
            ],
          },
        },
      ],
      supportedRuntimeModes: ["approval-required"],
      usageLimits: healthyReading,
    });
    const apiAccount = provider(apiId, {
      billingKind: "payPerUse",
      auth: { status: "authenticated", type: "apiKey" },
    });
    const ctx = {
      settings: {
        ...settings([primary, apiId, codexId]),
        providerInstances: {
          [primary]: { driver: claude },
          [apiId]: { driver: claude },
          [codexId]: { driver: ProviderDriverKind.make("codex") },
        },
      },
      providers: [provider(primary, { usageLimits: limitedReading }), apiAccount, codexAccount],
      recordedLimits: new Map(),
      mcpSignInsNeeded: new Map(),
      nowMs,
      projectId,
      selection: { instanceId: primary, model: "claude-opus-5-5", quotaAwareAuto: true },
    };

    // Full-access thread does not fail over onto a provider that only supports approval-required.
    assert.isUndefined(autoLimitFailoverTarget({ ...ctx, runtimeMode: "full-access" }, undefined));
    // Compatible runtimeMode moves onto Codex plan allowance and never onto the pay-per-use Claude account.
    assert.deepEqual(
      autoLimitFailoverTarget({ ...ctx, runtimeMode: "approval-required" }, undefined),
      {
        instanceId: codexId,
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
        quotaAwareAuto: true,
      },
    );
  });

  describe("a limited Auto chat whose task asked for a tier", () => {
    const codex = ProviderDriverKind.make("codex");
    const antigravity = ProviderDriverKind.make("antigravity");
    const codexId = ProviderInstanceId.make("codex_plan");
    const antigravityId = ProviderInstanceId.make("antigravity_plan");
    const listed = (...slugs: ReadonlyArray<string>) =>
      slugs.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null }));
    const claudeModels = [
      ...autoOpusModels,
      ...listed("claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"),
    ];
    const limitedCodex = provider(codexId, {
      driver: codex,
      models: listed("gpt-6.2-astra", "gpt-6.2-sol"),
      usageLimits: limitedReading,
    });
    const claudeAccount = provider(primary, {
      models: claudeModels,
      usageLimits: healthyReading,
    });
    const chat = (providers: ReadonlyArray<ServerProvider>, model: string) => ({
      settings: {
        ...settings(providers.map((account) => account.instanceId)),
        providerInstances: Object.fromEntries(
          providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
        ),
      },
      providers,
      recordedLimits: new Map(),
      mcpSignInsNeeded: new Map(),
      nowMs,
      projectId,
      selection: { instanceId: providers[0]!.instanceId, model, quotaAwareAuto: true },
    });
    const moved = (
      input: ReturnType<typeof chat>,
      routingConstraints: AutoRoutingConstraints | undefined,
    ) => {
      const target = autoLimitFailoverTarget({ ...input, routingConstraints }, undefined);
      return target && [target.instanceId, target.model];
    };

    it.each<[AutoRoutingConstraints | undefined, string]>([
      [undefined, "claude-opus-5-5"],
      [{ excludeVendorFamily: "openai" }, "claude-opus-5-5"],
      [{ capabilityTier: "fast" }, "claude-haiku-5-5"],
      [{ capabilityTier: "standard" }, "claude-sonnet-5-5"],
      [{ capabilityTier: "standard", minTier: "standard" }, "claude-sonnet-5-5"],
      [{ capabilityTier: "standard", minTier: "deep" }, "claude-opus-5-5"],
      [{ capabilityTier: "deep" }, "claude-opus-5-5"],
      [{ capabilityTier: "deep", minTier: "deep" }, "claude-opus-5-5"],
      [{ capabilityTier: "frontier", minTier: "deep" }, "claude-opus-5-5"],
      [{ minTier: "fast" }, "claude-opus-5-5"],
    ])("moves %o from Codex to %s on the Claude account", (constraints, model) => {
      const input = chat([limitedCodex, claudeAccount], "gpt-6.2-astra");
      assert.deepEqual(moved(input, constraints), [primary, model]);
    });

    it("picks the provider with the nearest tier, and its own provider when both are as near", () => {
      const carbon = provider(antigravityId, {
        driver: antigravity,
        models: listed("gemini-4-carbon"),
        usageLimits: healthyReading,
      });
      const opusOnly = provider(primary, { models: autoOpusModels, usageLimits: healthyReading });
      const standard = { capabilityTier: "standard" } as const;
      assert.deepEqual(moved(chat([limitedCodex, opusOnly, carbon], "gpt-6.2-astra"), standard), [
        antigravityId,
        "gemini-4-carbon",
      ]);

      // Only Sonnet is out of usage, so the same account still has Haiku and Opus.
      const sonnetLimited = provider(primary, {
        models: claudeModels,
        usageLimits: {
          ...healthyReading,
          windows: [
            ...healthyReading.windows,
            {
              ...limitedReading.windows[0]!,
              id: "sonnet",
              scope: { models: ["claude-sonnet-5-5"] },
            },
          ],
        },
      });
      const started = (...others: ReadonlyArray<ServerProvider>) =>
        chat([sonnetLimited, ...others], "claude-sonnet-5-5");
      const sol = provider(codexId, {
        driver: codex,
        models: listed("gpt-6.2-sol"),
        usageLimits: healthyReading,
      });
      assert.deepEqual(moved(started(carbon), standard), [antigravityId, "gemini-4-carbon"]);
      assert.deepEqual(moved(started(sol), standard), [primary, "claude-haiku-5-5"]);
    });

    it("waits instead of moving, or waking, for a model below the floor", () => {
      const deep = { capabilityTier: "deep", minTier: "deep" } as const;
      const below = { models: listed("claude-sonnet-5-5", "claude-haiku-5-5") };
      const healthy = provider(primary, { ...below, usageLimits: healthyReading });
      assert.isUndefined(moved(chat([limitedCodex, healthy], "gpt-6.2-astra"), deep));

      const limited = provider(primary, { ...below, usageLimits: limitedReading });
      const waiting = chat([limitedCodex, limited], "gpt-6.2-astra");
      const wakeAt = (routingConstraints: AutoRoutingConstraints) =>
        nextAutoFailoverRoomAt({ ...waiting, routingConstraints });
      assert.equal(wakeAt({ capabilityTier: "deep" }), Date.parse(limitedUntil));
      assert.isNull(wakeAt(deep));
    });

    it.effect("reads the tier its task asked for before a queued or later turn moves", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const asked = { capabilityTier: "standard" } as const;
        const threadId = ThreadId.make("thread:asked-for-a-tier");
        const runId = RunId.make("run:queued");
        const reads: Array<ReadonlyArray<string | undefined>> = [];
        const input = chat([limitedCodex, claudeAccount], "gpt-6.2-astra");
        const layer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                providerInstances: input.settings.providerInstances,
                failoverLimitedThreads: true,
              }).pipe(Layer.orDie),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(input.providers),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () => Effect.succeed(new Map()),
                getAutoRoutingConstraints: (...read) =>
                  Effect.sync(() => {
                    reads.push(read);
                    return asked;
                  }),
              }),
              Layer.mock(ProviderMcp.ProviderMcp)({
                listLoaded: () => Effect.succeedNone,
                discover: () => Effect.succeedNone,
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const launch = {
            selection: { instanceId: codexId, model: "gpt-6.2-astra" },
            projectId,
            requesterThreadId: threadId,
          };
          const queue = {
            threadLimited: false,
            runtimeMode: "full-access",
            sameDriverOnly: false,
            runId,
          } as const;
          const queued = yield* routing.failoverLaunch({
            ...launch,
            queue: { ...queue, auto: true },
          });
          assert.equal(queued.selection.model, "claude-sonnet-5-5");
          assert.deepEqual(yield* routing.routeStartedAuto!(launch), {
            kind: "reroute",
            routingConstraints: asked,
          });
          assert.deepEqual(reads, [[threadId, runId], [threadId]]);

          // A pinned chat's queued turn asked Auto for nothing.
          yield* routing.failoverLaunch({ ...launch, queue: { ...queue, auto: false } });
          assert.lengthOf(reads, 2);
        }).pipe(Effect.provide(layer));
      }),
    );
  });

  it("falls back to bounded backoff when a Claude or Antigravity refusal carries a stale, past, or unparseable resetAt (AB#10745)", () => {
    const refusedAt = "2026-11-03T11:45:00.000Z";
    const staleReset = "2026-11-03T11:30:00.000Z";
    const expectedHoldEndMs = Date.parse(refusedAt) + 5 * 60 * 60_000;
    const agId = ProviderInstanceId.make("antigravity_akucheri");
    const agDriver = ProviderDriverKind.make("antigravity");
    const claudeAccount = provider(primary, {
      auth: { status: "authenticated", funding: "included" },
    });
    const agAccount = provider(agId, {
      driver: agDriver,
      auth: { status: "authenticated", funding: "included" },
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    const baseSettings = {
      ...settings([primary, agId]),
      providerInstances: {
        [primary]: { driver: claude, enabled: true },
        [agId]: { driver: agDriver, enabled: true },
      },
    };

    // Stale resetAt <= refusedAt on Claude falls back to bounded backoff instead of dropping the refusal.
    assert.deepEqual(
      automaticAccountEligibility(claudeAccount, {
        projectId,
        model: "claude-opus-5-5",
        settings: baseSettings,
        recordedLimits: new Map([[primary, [{ refusedAt, resetAt: staleReset }]]]),
        nowMs,
      }),
      {
        kind: "usage_limited",
        model: "claude-opus-5-5",
        onCredits: false,
        limitedUntilMs: expectedHoldEndMs,
        limitedUntilEstimated: true,
      },
    );

    // Unparseable resetAt on Antigravity third-party pool holds Claude models while leaving Gemini eligible.
    const agRefusals = new Map([[agId, [{ refusedAt, resetAt: "", modelScope: "third-party" }]]]);
    assert.deepEqual(
      automaticAccountEligibility(agAccount, {
        projectId,
        model: "claude-opus-5-5",
        settings: baseSettings,
        recordedLimits: agRefusals,
        nowMs,
      }),
      {
        kind: "usage_limited",
        model: "claude-opus-5-5",
        onCredits: false,
        limitedUntilMs: expectedHoldEndMs,
        limitedUntilEstimated: true,
      },
    );
    assert.deepEqual(
      automaticAccountEligibility(agAccount, {
        projectId,
        model: "gemini-4-neon",
        settings: baseSettings,
        recordedLimits: agRefusals,
        nowMs,
      }),
      {
        kind: "eligible",
        model: "gemini-4-neon",
        onCredits: false,
        limitedUntilMs: null,
      },
    );

    // App-cap refusal with an unparseable resetAt still holds for the 1-hour app-cap retry window.
    assert.deepEqual(
      automaticAccountEligibility(claudeAccount, {
        projectId,
        model: "claude-opus-5-5",
        settings: baseSettings,
        recordedLimits: new Map([
          [primary, [{ refusedAt, resetAt: "invalid", appCap: true as const }]],
        ]),
        nowMs,
      }),
      {
        kind: "usage_limited",
        model: "claude-opus-5-5",
        onCredits: false,
        limitedUntilMs: Date.parse(refusedAt) + 60 * 60_000,
        limitedUntilEstimated: true,
      },
    );
  });

  it.effect(
    "scheduledRunBlock does not probe or prematurely lift a fresh refusal within an hour of refusedAt (AB#10745)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-11-03T12:00:00.000Z"));
        const refusedAt = "2026-11-03T11:50:00.000Z";
        const resetAt = "2026-11-03T20:00:00.000Z";
        const lifted = yield* Ref.make(false);
        const reads = yield* Ref.make(0);
        const usage = (checkedAt: string, usedPercent: number) => ({
          checkedAt,
          windows: [
            {
              id: "five_hour",
              kind: "session" as const,
              label: "5h",
              usedPercent,
              resetsAt: resetAt,
            },
          ],
        });
        const layer = AccountRouting.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderMcp.ProviderMcp)({}),
              ServerSettings.layerTest({ providerInstances: { [primary]: { driver: claude } } }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getUsageLimitedProviderInstances: () =>
                  Ref.get(lifted).pipe(
                    Effect.map(
                      (done) => new Map(done ? [] : [[primary, [{ refusedAt, resetAt }]]]),
                    ),
                  ),
                liftUsageLimitHolds: () => Ref.set(lifted, true),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  provider(primary, { usageLimits: usage("2026-11-03T11:40:00.000Z", 40) }),
                ]),
                refreshInstance: () =>
                  Effect.gen(function* () {
                    yield* Ref.update(reads, (value) => value + 1);
                    const now = DateTime.formatIso(yield* DateTime.now);
                    return [provider(primary, { usageLimits: usage(now, 40) })];
                  }),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const routing = yield* AccountRouting.AccountRouting;
          const check = routing.scheduledRunBlock({
            selection: { instanceId: primary, model: "claude-opus-5-5" },
            projectId,
            delegates: [],
          });
          // 10 minutes after refusal: stays blocked without probing or lifting.
          assert.deepEqual(yield* check, {
            driver: claude,
            until: resetAt,
            accounts: [primary],
          });
          assert.equal(yield* Ref.get(reads), 0);
          assert.isFalse(yield* Ref.get(lifted));

          // 25 minutes after refusal (second consecutive scheduled check): still blocked, no probe.
          yield* TestClock.adjust("15 minutes");
          assert.deepEqual(yield* check, {
            driver: claude,
            until: resetAt,
            accounts: [primary],
          });
          assert.equal(yield* Ref.get(reads), 0);
          assert.isFalse(yield* Ref.get(lifted));

          // Once a full hour past refusedAt has elapsed (12:50:00Z), probing is allowed again.
          yield* TestClock.adjust("35 minutes");
          assert.equal(yield* check, null);
          assert.equal(yield* Ref.get(reads), 1);
          assert.isTrue(yield* Ref.get(lifted));
        }).pipe(Effect.provide(layer));
      }),
  );
});
