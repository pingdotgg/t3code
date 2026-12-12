import { it as effectIt } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderFunding } from "@t3tools/contracts/model";
import type { AutoRouteDecision } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { verifyInitializedAutoRoute } from "./autoQuotaRetry.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  autoQuotaAccountBinding,
  autoQuotaCapacities,
  earliestAutoQuotaRecovery,
} from "./autoQuotaCapacity.ts";

const nowMs = Date.parse("2026-11-03T12:00:00Z");
const minutes = (count: number) => count * 60_000;
const at = (offset: number) => DateTime.formatIso(DateTime.makeUnsafe(nowMs + minutes(offset)));
const projectId = ProjectId.make("project:auto-capacity");

function pool(
  id: string,
  usedPercent: number,
  reset?: number,
  scope?: ServerProviderUsageWindow["scope"],
): ServerProviderUsageWindow {
  return {
    id,
    kind: "other",
    label: id,
    usedPercent,
    ...(reset === undefined ? {} : { resetsAt: at(reset) }),
    ...(scope === undefined ? {} : { scope }),
  };
}

function provider(
  driver: string,
  id: string,
  windows: readonly ServerProviderUsageWindow[] = [],
): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(id),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    checkedAt: at(0),
    auth: { status: "authenticated", funding: "included" },
    models: ["alpha", "beta", "gamma"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: at(-1), accountKey: id, windows },
  };
}

const context = (providers: ServerProvider[], model = "alpha") => ({
  projectId,
  providers,
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      providers.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, enabled: true },
      ]),
    ),
  },
  nowMs,
  selections: providers.map(({ instanceId }) => ({ instanceId, model })),
  executableInstanceIds: new Set(providers.map(({ instanceId }) => instanceId)),
  recordedLimits: new Map(),
});

describe("autoQuotaCapacities", () => {
  it("measures only complete stream inventories and keeps separate setup logins distinct", () => {
    const streamed = (id: string, fingerprint: string, omitSession = false) => ({
      ...provider("claudeAgent", id),
      expectedRateWindows: ["five_hour", "seven_day"],
      usageLimits: {
        checkedAt: at(-1),
        streamOnly: true as const,
        credentialFingerprint: "provisional:" + fingerprint,
        windows: [
          { ...pool("five_hour", 45, 90, "account"), kind: "session" as const, observedAt: at(-1) },
          {
            ...pool("seven_day", 55, 3000, "account"),
            kind: "weekly" as const,
            observedAt: at(-18),
          },
        ].slice(omitSession ? 1 : 0),
      },
    });
    const a = streamed("a", "first");
    const b = streamed("b", "second");
    const accounts = autoQuotaCapacities(context([a, b]));
    expect(accounts).toHaveLength(2);
    expect(accounts[0]?.key).toBeTruthy();
    expect(accounts[0]?.key).not.toBe(accounts[1]?.key);
    expect(accounts.map((account) => account.routes[0]?.inventory)).toEqual([
      "measured",
      "measured",
    ]);
    const [partial] = autoQuotaCapacities(context([streamed("c", "third", true)]));
    expect(partial?.routes[0]?.inventory).toBe("partial");
    const [aliases] = autoQuotaCapacities(context([a, streamed("alias", "first")]));
    expect(aliases?.routes.map((route) => route.inventory)).toEqual(["measured", "measured"]);
    const [unverified] = autoQuotaCapacities(context([{ ...a, expectedRateWindows: [] }]));
    expect(unverified?.routes[0]?.inventory).toBe("partial");
    const [scoped] = autoQuotaCapacities(
      context([
        {
          ...a,
          usageLimits: {
            ...a.usageLimits,
            windows: [
              a.usageLimits.windows[0]!,
              { ...a.usageLimits.windows[1]!, scope: { models: ["alpha"] } },
            ],
          },
        },
      ]),
    );
    expect(scoped?.routes[0]?.inventory).toBe("partial");
    const [failed] = autoQuotaCapacities(
      context([
        {
          ...a,
          usageLimits: { ...a.usageLimits, unavailable: { reason: "probeFailed" } },
        },
      ]),
    );
    expect(failed?.routes[0]?.inventory).toBe("partial");
  });
  effectIt.effect(
    "rechecks the chosen model funding in the initialized workspace and rejects a replaced login or failed live observation",
    () =>
      Effect.gen(function* () {
        const original = provider("fourth-driver", "adapter-login");
        const account: ServerProvider = {
          ...original,
          auth: { ...original.auth, fundingScope: "workspace", profileId: "alice" },
        };
        const threadId = ThreadId.make("thread:funding");
        const selection = { instanceId: account.instanceId, model: "beta" };
        const included = new Map([[account.instanceId, new Map([["beta", "included" as const]])]]);
        const candidates = {
          ...context([account], "beta"),
          mcpSignInsNeeded: new Map(),
          workspaceFundingByModel: included,
        };
        const entitlement = autoQuotaCapacities(candidates)[0]!;
        const decision: AutoRouteDecision = {
          version: 1,
          driver: account.driver,
          selection,
          entitlement: entitlement.key,
          accountBinding: autoQuotaAccountBinding(account, candidates.settings),
          decidedAt: at(0),
          workClass: "interactive",
          reason: "only_available",
          alternative: null,
          resetsAt: null,
          observedAt: null,
          inventory: "unknown",
        };
        const evaluate = (fresh: ServerProvider | null, funding: ServerProviderFunding) =>
          verifyInitializedAutoRoute({
            projectId,
            threadId,
            decision,
            cwd: "/selected/worktree",
            registered: new Set([account.instanceId]),
            registry: {
              observeAutoStartAccount: () => Effect.succeed(fresh),
              fundingForWorkspace: (input) => {
                expect([input.provider.instanceId, input.model, input.cwd]).toEqual([
                  account.instanceId,
                  "beta",
                  "/selected/worktree",
                ]);
                return Effect.succeed(funding);
              },
            },
            accounts: {
              quotaCandidateContext: (request) => {
                expect(request.cwd).toBe("/selected/worktree");
                return Effect.succeed(candidates);
              },
            },
          }).pipe(Effect.option, Effect.map(Option.isSome));
        expect(yield* evaluate(account, "included")).toBe(true);
        expect(yield* evaluate(account, "metered")).toBe(false);
        expect(
          yield* evaluate({ ...account, auth: { ...account.auth, profileId: "bob" } }, "included"),
        ).toBe(false);
        const { usageLimits: _unidentified, ...withoutLoginEvidence } = account;
        expect(yield* evaluate(withoutLoginEvidence, "included")).toBe(false);
        expect(yield* evaluate(null, "included")).toBe(false);
      }),
  );

  effectIt.effect(
    "recovers a legacy allowance receipt only from its confirmed active credential",
    () =>
      Effect.gen(function* () {
        const original = provider("antigravity", "google");
        const owner = (fingerprint: string, accountKey?: string): ServerProvider => ({
          ...original,
          auth: { ...original.auth, type: "oauth-personal" },
          usageLimits: {
            checkedAt: at(0),
            windows: [],
            credentialFingerprint: fingerprint,
            ...(accountKey ? { accountKey } : {}),
          },
        });
        const a = "a".repeat(64);
        const b = "b".repeat(64);
        const verify = (
          saved: ServerProvider,
          observed: ServerProvider,
          active?: string | null,
          bound = false,
        ) => {
          const candidates = { ...context([observed]), mcpSignInsNeeded: new Map() };
          const decision: AutoRouteDecision = {
            version: 1,
            driver: saved.driver,
            selection: candidates.selections[0]!,
            entitlement: autoQuotaCapacities(context([saved]))[0]!.key,
            ...(bound
              ? { accountBinding: autoQuotaAccountBinding(saved, candidates.settings) }
              : {}),
            decidedAt: at(-60),
            workClass: "interactive",
            reason: "only_available",
            alternative: null,
            resetsAt: null,
            observedAt: null,
            inventory: "unknown",
          };
          return verifyInitializedAutoRoute({
            projectId,
            threadId: ThreadId.make("saved-thread"),
            cwd: "/work",
            decision,
            registered: candidates.executableInstanceIds,
            registry: {
              observeAutoStartAccount: () => Effect.succeed(observed),
              ...(active === undefined
                ? {}
                : {
                    confirmAutoCredentialOwner: (p: ServerProvider) =>
                      Effect.succeed(
                        active === null
                          ? undefined
                          : p.usageLimits?.credentialFingerprint === active,
                      ),
                  }),
            },
            accounts: { quotaCandidateContext: () => Effect.succeed(candidates) },
          }).pipe(Effect.result);
        };
        expect((yield* verify(owner(a), owner(a), a))._tag).toBe("Success");
        expect((yield* verify(owner(a), owner(a), a, true))._tag).toBe("Success");
        const other = { ...owner(a), driver: ProviderDriverKind.make("custom") };
        expect((yield* verify(other, other, null, true))._tag).toBe("Success");
        const profileOnly = {
          ...owner(a),
          auth: { ...owner(a).auth, profileId: "saved-profile" },
          usageLimits: { checkedAt: at(0), windows: [] },
        };
        for (const refused of [
          verify(owner(a), owner(a), b, true),
          verify(owner(a), owner(b), b, true),
          verify(profileOnly, profileOnly, b, true),
          verify(owner(a), owner(a), b),
          verify(owner(a), owner(b), b),
          verify(owner(a), owner(a)),
          verify(owner(a, "shared-workspace"), owner(b, "shared-workspace"), b),
        ]) {
          const result = yield* refused;
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure")
            expect(result.failure.message).toContain("Start a new run with Auto");
        }
      }),
  );

  it("waits for each required pool on one account and chooses the first executable account that recovers", () => {
    const a = provider("custom-a", "a1", [
      pool("session", 100, 20),
      pool("alpha-week", 100, 240, { models: ["alpha", "beta"] }),
      pool("gamma-only", 100, 5, { models: ["gamma"] }),
      pool("monthly-bill", 100, 1000, "spending-cap"),
    ]);
    const b = provider("custom-a", "a2", [pool("session", 100, 40)]);
    const input = context([a, b]);
    const accounts = autoQuotaCapacities(input);
    expect(accounts[0]?.routes[0]).toMatchObject({
      recovery: { kind: "measured", atMs: nowMs + minutes(240), waitMs: minutes(240) },
      inventory: "measured",
      windows: [
        { id: "session", remainingPercent: 0, resetsAt: at(20), timeToResetMs: minutes(20) },
        { id: "alpha-week", remainingPercent: 0, resetsAt: at(240), timeToResetMs: minutes(240) },
      ],
    });
    expect(earliestAutoQuotaRecovery(accounts)).toEqual({
      kind: "measured",
      atMs: nowMs + minutes(40),
      waitMs: minutes(40),
      selection: { instanceId: b.instanceId, model: "alpha" },
    });
    expect(earliestAutoQuotaRecovery(autoQuotaCapacities(context([a], "gamma")))).toMatchObject({
      atMs: nowMs + minutes(20),
    });
    const untilLater = new Map([
      [a.instanceId, [{ refusedAt: at(-1), resetAt: at(310), modelScope: "alpha" }]],
    ]);
    expect(
      earliestAutoQuotaRecovery(
        autoQuotaCapacities({ ...context([a]), recordedLimits: untilLater }),
      ),
    ).toMatchObject({ atMs: nowMs + minutes(310) });
  });

  it("separates a provider timestamp, a refusal retry estimate, a stale reading and an unknown recovery", () => {
    const partial = provider("custom-a", "a", [
      { ...pool("old", 19, 5), observedAt: at(-15) },
      pool("current", 5.5),
      pool("just-reset", 100, -1),
      pool("elsewhere", 100, 100, { models: ["beta"] }),
    ]);
    const refused = provider("custom-b", "b");
    const unreported = provider("custom-c", "c", [
      pool("alpha-only", 100, 40, { models: ["alpha"] }),
    ]);
    const denied: ServerProvider = {
      ...unreported,
      usageLimits: { ...unreported.usageLimits!, usageAllowed: false },
    };
    const unmetered = provider("custom-d", "d");
    const { usageLimits: _limits, ...withoutMeter } = unmetered;
    const paid: ServerProvider = {
      ...provider("custom-e", "e"),
      auth: { status: "authenticated", funding: "metered" },
    };
    const claudeScoped = provider("claudeAgent", "claude-scoped", [
      pool("alpha-only", 100, 40, { models: ["alpha"] }),
    ]);
    const claudeDenied: ServerProvider = {
      ...claudeScoped,
      usageLimits: { ...claudeScoped.usageLimits!, usageAllowed: false },
    };
    const claudeBlocked = provider("claudeAgent", "claude-blocked");
    const claudeRefused: ServerProvider = {
      ...claudeBlocked,
      usageLimits: { ...claudeBlocked.usageLimits!, usageAllowed: false },
    };
    const lapsedCredit: ServerProvider = {
      ...provider("claudeAgent", "claude-api"),
      billingKind: "payPerUse",
      payPerUse: {
        linkedPlanInstanceId: ProviderInstanceId.make("claude-plan"),
        grantUsd: 50,
        meteringStartedAt: at(-90_000),
        unpricedUsage: false,
        cycleStart: at(-90_000),
        cycleEnd: at(-60),
        estimatedRemainingUsd: 0,
        balanceState: "exhausted",
        checkedAt: at(-1),
        spendSource: "metered",
        spendUsd: null,
      },
    };
    const input = context([
      partial,
      refused,
      denied,
      withoutMeter,
      paid,
      claudeDenied,
      claudeRefused,
      lapsedCredit,
    ]);
    const accounts = autoQuotaCapacities({
      ...input,
      recordedLimits: new Map([[refused.instanceId, [{ refusedAt: at(0), resetAt: null }]]]),
    });
    expect(accounts.map((account) => account.driver)).toEqual([
      "custom-a",
      "custom-b",
      "custom-c",
      "custom-d",
      "claudeAgent",
      "claudeAgent",
    ]);
    // Pay-per-use API-credit accounts are metered and never enter Auto quota capacities.
    expect(
      accounts.flatMap((account) => account.routes.map((route) => route.selection.instanceId)),
    ).not.toContain(lapsedCredit.instanceId);
    // A refusal with no known end is unknown, not a recovery at a scoped reset or never.
    expect(accounts.slice(4).map((account) => account.routes[0]?.recovery)).toEqual([
      { kind: "unknown" },
      { kind: "unknown" },
    ]);
    expect(accounts[0]?.routes[0]).toMatchObject({
      inventory: "partial",
      recovery: { kind: "ready" },
      windows: [
        { id: "old", evidence: "unknown", remainingPercent: null },
        {
          id: "current",
          evidence: "measured",
          remainingPercent: 94.5,
          resetsAt: null,
          timeToResetMs: null,
        },
        { id: "just-reset", evidence: "unknown", remainingPercent: null, timeToResetMs: 0 },
      ],
    });
    expect(accounts[1]?.routes[0]?.recovery).toEqual({
      kind: "estimated",
      atMs: nowMs + minutes(300),
      waitMs: minutes(300),
    });
    expect(accounts[2]?.routes[0]?.recovery).toEqual({ kind: "unknown" });
    expect(accounts[3]?.routes[0]).toMatchObject({
      inventory: "unknown",
      windows: [],
      recovery: { kind: "ready" },
    });
  });

  it("keeps a single entitlement and its refusals across executable aliases and excludes observation-only reports", () => {
    const first = provider("custom-a", "a", [pool("pool", 40, 30)]);
    const alias = { ...first, instanceId: ProviderInstanceId.make("alias") };
    const report = provider("custom-a", "hub-only", [pool("pool", 0, 1)]);
    const input = {
      ...context([first, alias, report]),
      executableInstanceIds: new Set([first.instanceId, alias.instanceId]),
      recordedLimits: new Map([[first.instanceId, [{ refusedAt: at(-1), resetAt: at(40) }]]]),
    };
    const accounts = autoQuotaCapacities(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.routes.map(({ selection }) => selection.instanceId)).toEqual([
      first.instanceId,
      alias.instanceId,
    ]);
    expect(accounts[0]?.routes.every(({ recovery }) => recovery.kind === "measured")).toBe(true);
    expect(earliestAutoQuotaRecovery(accounts)).toMatchObject({ atMs: nowMs + minutes(40) });
  });

  it.each([false, true])(
    "keeps an unverified alias from changing a workspace allowance (%s)",
    (allowed) => {
      const base = provider("custom", "known");
      const known: ServerProvider = {
        ...base,
        auth: { ...base.auth, email: "same@example.test", workspaceId: "known-workspace" },
        usageLimits: {
          ...base.usageLimits!,
          checkedAt: at(-32),
          plan: "subscription",
          usageAllowed: allowed,
        },
      };
      const ambiguous: ServerProvider = {
        ...base,
        instanceId: ProviderInstanceId.make("other"),
        auth: { status: "authenticated", email: "same@example.test", funding: "metered" },
        usageLimits: { checkedAt: at(-21), usageAllowed: !allowed, plan: "metered", windows: [] },
      };
      const own = autoQuotaCapacities(context([known]))[0]!;
      const otherPlan: ServerProvider = {
        ...ambiguous,
        auth: { ...ambiguous.auth, workspaceId: known.auth.workspaceId },
        usageLimits: { ...ambiguous.usageLimits!, accountKey: known.usageLimits!.accountKey },
      };
      const meteredModel: ServerProvider = {
        ...otherPlan,
        auth: known.auth,
        models: known.models.map((model) => ({ ...model, funding: "metered" })),
        usageLimits: { ...otherPlan.usageLimits!, plan: known.usageLimits!.plan },
      };
      for (const peer of [ambiguous, otherPlan, meteredModel]) {
        const [shared] = autoQuotaCapacities(context([known, peer]));
        expect(shared?.key).toBe(own.key);
        expect(shared?.routes).toEqual(own.routes);
      }
      const includedUnknown: ServerProvider = {
        ...ambiguous,
        auth: { ...ambiguous.auth, funding: "included" },
        usageLimits: { ...ambiguous.usageLimits!, plan: known.usageLimits!.plan },
      };
      const separate = autoQuotaCapacities(context([known, includedUnknown]));
      expect(separate.find((p) => p.key === own.key)?.routes).toEqual(own.routes);
      expect(separate.find((p) => p.key === null)?.routes[0]?.selection.instanceId).toBe(
        includedUnknown.instanceId,
      );
    },
  );

  it("keeps accounts fragmented when neither account alone has room across every required pool", () => {
    const a = provider("custom-a", "a", [pool("short", 0, 20), pool("long", 100, 240)]);
    const b = provider("custom-a", "b", [pool("short", 100, 20), pool("long", 0, 240)]);
    const accounts = autoQuotaCapacities(context([a, b]));
    expect(accounts).toHaveLength(2);
    expect(earliestAutoQuotaRecovery(accounts)).toEqual({
      kind: "measured",
      atMs: nowMs + minutes(20),
      waitMs: minutes(20),
      selection: { instanceId: b.instanceId, model: "alpha" },
    });
  });

  it("synthesizes a measured monthly API credit window when a consolidated Claude plan is exhausted", () => {
    const cycleEnd = at(72 * 60);
    const consolidated: ServerProvider = {
      ...provider("claudeAgent", "claude-work", [pool("weekly", 100, 120 * 60)]),
      usageLimits: {
        checkedAt: at(-1),
        usageAllowed: false,
        windows: [pool("weekly", 100, 120 * 60)],
      },
      payPerUse: {
        linkedPlanInstanceId: ProviderInstanceId.make("claude-work"),
        grantUsd: 200,
        meteringStartedAt: at(-24 * 60),
        unpricedUsage: false,
        cycleStart: at(-24 * 60),
        cycleEnd,
        estimatedRemainingUsd: 160,
        balanceState: "available",
        checkedAt: at(-1),
        spendSource: "metered",
        spendUsd: 20,
        enabled: true,
      },
    };
    const [account] = autoQuotaCapacities(context([consolidated]));
    expect(account?.routes[0]).toMatchObject({
      recovery: { kind: "ready" },
      onCredits: false,
      inventory: "measured",
      windows: [
        {
          id: "api_credit",
          evidence: "measured",
          remainingPercent: 80,
          resetsAt: cycleEnd,
        },
      ],
    });
  });
});
