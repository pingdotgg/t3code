import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitEstimate,
  type UsageLimitEstimateWindow,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
  usageEstimateSplit,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("keeps an instance's failed reading instead of a hub it is not sent to", () => {
    const failed: ServerProviderUsageLimits = {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed" },
    };
    const direct = { ...claudeInstance(failed), auth: { status: "authenticated" as const } };
    const elsewhere = claudeInstance(unsupported);
    const readableHub = hub("Hub", [{ id: "a.json", limits: limitsAt(20) }]);
    const otherHub = hub("Other", [{ id: "a.json", limits: limitsAt(20) }], "http://hub");
    expect(resolveThreadDetailsLimits(instanceId, null, [direct], [readableHub], now)).toEqual({
      kind: "instance",
      limits: failed,
    });
    expect(resolveThreadDetailsLimits(instanceId, null, [elsewhere], [otherHub], now)).toEqual({
      kind: "instance",
      limits: unsupported,
    });
  });

  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });
});

describe("resolveThreadHttpQuotas", () => {
  it("shows only the quota accounts bound to the thread's provider instance", () => {
    const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 } as const;
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("quota"),
      kind: "http",
      label: "Quota server",
      checkedAt,
      accounts: [],
      quotaAccounts: [
        { id: "bound", label: "Work plan", providerInstanceId: instanceId, windows: [window] },
        { id: "unbound", label: "Unbound", windows: [window] },
        {
          id: "other",
          label: "Other plan",
          providerInstanceId: ProviderInstanceId.make("other"),
          windows: [window],
        },
      ],
    };
    expect(
      resolveThreadHttpQuotas(instanceId, [source]).map((quota) => quota.accountLabel),
    ).toEqual(["Work plan"]);
    expect(resolveThreadHttpQuotas(null, [source])).toEqual([]);
  });
});

describe("usageEstimateSplit", () => {
  const anotherInstance = ProviderInstanceId.make("other-account");
  const window: UsageLimitEstimateWindow = {
    windowId: "five_hour",
    since: "2026-10-30T07:00:00.000Z",
    until: checkedAt,
    changePercent: 50,
    pricedUsd: 125,
    buckets: [
      { initiative: "elsewhere", usd: 20, percent: 8 },
      { initiative: "alpha", usd: 75, percent: 30 },
      { initiative: null, usd: 30, percent: 12 },
    ],
  };
  const weekly: UsageLimitEstimateWindow = {
    ...window,
    windowId: "seven_day",
    pricedUsd: 40,
    buckets: [{ initiative: "alpha", usd: 40, percent: 15 }],
  };

  function estimate(windows: readonly UsageLimitEstimateWindow[]): UsageLimitEstimate {
    return {
      accounts: [
        {
          instanceIds: [anotherInstance],
          lastSampleAt: window.since,
          windows: [{ ...window, pricedUsd: 999, buckets: [] }],
        },
        {
          instanceIds: [ProviderInstanceId.make("alias"), instanceId],
          lastSampleAt: checkedAt,
          windows,
        },
      ],
    };
  }

  const thisInitiative = { kind: "thisInitiative", usd: 75, percent: 30 };
  const otherInitiatives = { kind: "otherInitiatives", usd: 20, percent: 8 };
  const everythingElse = { kind: "everythingElse", usd: 30, percent: 12 };

  it.each([
    {
      name: "sorts all three categories",
      buckets: window.buckets,
      segments: [thisInitiative, otherInitiatives, everythingElse],
    },
    {
      name: "adds both amounts from every other initiative",
      buckets: [...window.buckets, { initiative: "beta", usd: 5, percent: 2 }],
      segments: [
        thisInitiative,
        { kind: "otherInitiatives", usd: 25, percent: 10 },
        everythingElse,
      ],
    },
    {
      name: "omits this initiative with zero dollars even if its percent is nonzero",
      buckets: window.buckets.map((bucket) =>
        bucket.initiative === "alpha" ? { ...bucket, usd: 0 } : bucket,
      ),
      segments: [otherInitiatives, everythingElse],
    },
    {
      name: "omits other initiatives with zero dollars",
      buckets: window.buckets.map((bucket) =>
        bucket.initiative === "elsewhere" ? { ...bucket, usd: 0 } : bucket,
      ),
      segments: [thisInitiative, everythingElse],
    },
    {
      name: "omits everything else with zero dollars",
      buckets: window.buckets.map((bucket) =>
        bucket.initiative === null ? { ...bucket, usd: 0 } : bucket,
      ),
      segments: [thisInitiative, otherInitiatives],
    },
    {
      name: "retains sub-cent spend with a zero percentage and drops malformed spend",
      buckets: [
        { initiative: "alpha", usd: 0.001, percent: 0 },
        { initiative: "invalid", usd: -2, percent: 4 },
        { initiative: null, usd: 5, percent: Number.NaN },
      ],
      segments: [{ kind: "thisInitiative", usd: 0.001, percent: 0 }],
    },
    {
      name: "adds amounts if a bucket is repeated",
      buckets: [...window.buckets, { initiative: "alpha", usd: 5, percent: 2 }],
      segments: [
        { kind: "thisInitiative", usd: 80, percent: 32 },
        otherInitiatives,
        everythingElse,
      ],
    },
    {
      name: "preserves estimates above one hundred percentage points across a reset",
      buckets: [{ initiative: "alpha", usd: 75, percent: 101 }],
      segments: [{ kind: "thisInitiative", usd: 75, percent: 101 }],
    },
  ])("$name", ({ buckets, segments }) => {
    expect(
      usageEstimateSplit(estimate([{ ...window, buckets }, weekly]), instanceId, "alpha"),
    ).toEqual(
      new Map([
        ["five_hour", { pricedUsd: 125, segments, lastSampleAt: checkedAt }],
        [
          "seven_day",
          {
            pricedUsd: 40,
            segments: [{ kind: "thisInitiative", usd: 40, percent: 15 }],
            lastSampleAt: checkedAt,
          },
        ],
      ]),
    );
  });

  it("uses only the priced total of each matched window outside an initiative", () => {
    expect(
      usageEstimateSplit(estimate([{ ...window, buckets: [] }, weekly]), instanceId, null),
    ).toEqual(
      new Map([
        ["five_hour", { pricedUsd: 125, segments: null, lastSampleAt: checkedAt }],
        ["seven_day", { pricedUsd: 40, segments: null, lastSampleAt: checkedAt }],
      ]),
    );
  });

  it.each([undefined, { accounts: [] }, estimate([window])])(
    "returns null when no account matches (%j)",
    (input) =>
      expect(usageEstimateSplit(input, ProviderInstanceId.make("missing"), "alpha")).toBeNull(),
  );

  it.each(
    [
      [],
      [{ ...window, pricedUsd: 0 }],
      [{ ...window, pricedUsd: -1 }],
      [{ ...window, pricedUsd: Number.POSITIVE_INFINITY }],
    ].map((windows) => ({ windows })),
  )("keeps no rows without a valid priced window (%j)", ({ windows }) =>
    expect(usageEstimateSplit(estimate(windows), instanceId, null)).toEqual(new Map()),
  );

  it("keeps no initiative rows for a window with no usable bucket", () => {
    expect(usageEstimateSplit(estimate([{ ...window, buckets: [] }]), instanceId, "alpha")).toEqual(
      new Map(),
    );
  });
});
