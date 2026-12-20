import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { isStaleUsage, selectLimitWindow, sidebarAccounts, windowReading } from "./sidebarUsage";

type HttpQuotaAccount = NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]>[number];

const checkedAt = "2026-12-13T08:00:00.000Z";
const now = Date.parse(checkedAt);
const session: ServerProviderUsageWindow = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 14,
  windowDurationMins: 300,
  resetsAt: "2026-12-13T10:30:00.000Z",
};
const weekly: ServerProviderUsageWindow = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 68,
  windowDurationMins: 10080,
};

function provider(id: string, workspaceId: string, usedPercent: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "a@example.invalid", workspaceId },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt, windows: [{ ...session, usedPercent }, weekly] },
  };
}

function environment(label: string, ...providers: ServerProvider[]) {
  return [
    EnvironmentId.make(label),
    { entry: { target: { label } }, serverConfig: { providers } },
  ] as const;
}

function httpSource(quotaAccounts: readonly HttpQuotaAccount[]): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make("http-local-quota"),
    kind: "http",
    label: "AcmeQuota",
    checkedAt,
    accounts: [],
    quotaAccounts,
  };
}

function httpEnvironment(
  label: string,
  source: UsageLimitSourceSnapshot,
  providers: readonly ServerProvider[] = [],
) {
  return [
    EnvironmentId.make(label),
    { entry: { target: { label } }, serverConfig: { providers, usageLimitSources: [source] } },
  ] as const;
}

const dailyQuota: HttpQuotaAccount = {
  id: "acme",
  label: "AcmeQuota",
  windows: [
    {
      id: "daily-theos",
      kind: "session",
      label: "Theos · daily (12.5/240 used)",
      usedPercent: 5.2,
      resetsAt: "2026-12-14T08:50:17.000Z",
    },
  ],
};

describe("sidebar accounts", () => {
  it("adapts HTTP quota windows with their native labels and no fabricated secondary quota", () => {
    const entries = sidebarAccounts(new Map([httpEnvironment("local", httpSource([dailyQuota]))]));

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      session: dailyQuota.windows[0],
      weekly: null,
      sessionLabel: "Theos · daily (12.5/240 used)",
      weeklyLabel: null,
      account: {
        displayName: "AcmeQuota",
        sourceLabel: null,
        limits: { checkedAt, windows: dailyQuota.windows },
      },
    });
  });

  it("resolves linked HTTP quota identity and deduplicates repeated account ids", () => {
    const instanceId = ProviderInstanceId.make("acme-instance");
    const native = {
      ...provider("acme-instance", "workspace", 10),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "AcmeQuota",
      accentColor: "#3b82f6",
      iconUrl: "https://agentclientprotocol.com/registry/acme.svg",
      usageLimits: undefined,
    };
    const quota = { ...dailyQuota, providerInstanceId: instanceId };

    const entries = sidebarAccounts(
      new Map([httpEnvironment("local", httpSource([quota, quota]), [native])]),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]?.account).toMatchObject({
      key: "local:http-local-quota:acme",
      driver: "acpRegistry",
      displayName: "AcmeQuota",
      accentColor: "#3b82f6",
      iconUrl: "https://agentclientprotocol.com/registry/acme.svg",
    });
  });

  it("uses a unique provider display-name match for an unlinked HTTP account", () => {
    const native = {
      ...provider("acme-instance", "workspace", 10),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "AcmeQuota",
      accentColor: "#3b82f6",
      usageLimits: undefined,
    };

    const entries = sidebarAccounts(
      new Map([httpEnvironment("local", httpSource([dailyQuota]), [native])]),
    );

    expect(entries[0]?.account).toMatchObject({
      driver: "acpRegistry",
      accentColor: "#3b82f6",
    });
  });
  it("deduplicates the same workspace across hosts and keeps independent workspaces", () => {
    const entries = sidebarAccounts(
      new Map([
        environment("local", provider("personal", "a", 22)),
        environment("remote", provider("alias", "a", 22), provider("work", "b", 80)),
      ]),
    );
    expect(entries.map((entry) => entry.session?.usedPercent)).toEqual([22, 80]);
    expect(entries[0]?.account.environments.map((entry) => entry.label)).toEqual([
      "local",
      "remote",
    ]);
    expect(new Set(entries.map((entry) => entry.account.key)).size).toBe(2);
  });
  it("does not show old values after sign-out, access denial or unsupported subscriptions", () => {
    const item = provider("local", "a", 45);
    expect(sidebarAccounts(new Map())).toEqual([]);
    for (const override of [
      { auth: { status: "unauthenticated" } },
      { usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } } },
      { usageLimits: { checkedAt, windows: [session], needsUsageAccess: true } },
      { usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } } },
      { usageLimits: { checkedAt, windows: [{ ...weekly, kind: "monthly" }] } },
    ] as const) {
      expect(sidebarAccounts(new Map([environment("local", { ...item, ...override })]))).toEqual(
        [],
      );
    }
  });
  it("marks disconnected and old reports as stale", () => {
    expect(isStaleUsage(checkedAt, true, now)).toBe(false);
    expect(isStaleUsage(checkedAt, false, now)).toBe(true);
    expect(isStaleUsage(checkedAt, true, now + 600000)).toBe(true);
    expect(isStaleUsage("invalid", true, now)).toBe(true);
  });
});

describe("individual allowance windows", () => {
  it("uses general limits in either order, and rejects ambiguous or scoped reports", () => {
    const scoped = [
      { ...weekly, id: "seven_day_opus" },
      { ...weekly, id: "custom", modelIds: ["other"] },
    ];
    expect(selectLimitWindow([...scoped, weekly, session], "weekly")).toBe(weekly);
    expect(selectLimitWindow(scoped, "weekly")).toBeNull();
    expect(
      selectLimitWindow(
        [
          { ...session, id: "a" },
          { ...session, id: "b" },
        ],
        "session",
      ),
    ).toBeNull();
    expect(selectLimitWindow([{ ...weekly, id: "primary" }], "session")).toBeNull();
    expect(selectLimitWindow([{ ...weekly, id: "primary" }], "weekly")?.usedPercent).toBe(68);
    expect(
      selectLimitWindow([{ ...session, kind: "other", id: "custom" }], "session")?.usedPercent,
    ).toBe(14);
    expect(selectLimitWindow([weekly], "session")).toBeNull();
  });
  it.each([NaN, Infinity, -1, 101, undefined])("rejects invalid usage %s", (usedPercent) => {
    expect(
      selectLimitWindow([{ ...session, usedPercent: usedPercent as number }], "session"),
    ).toBeNull();
  });
  it("preserves the reading at expiry and omits unknown pace", () => {
    expect(windowReading(session, now)).toMatchObject({
      remaining: 86,
      pace: 50,
      resetting: false,
    });
    expect(windowReading(session, now + 150 * 60000)).toMatchObject({
      remaining: 86,
      pace: null,
      resetting: true,
    });
    expect(windowReading({ ...session, windowDurationMins: undefined }, now).pace).toBeNull();
    expect(windowReading(weekly, now).pace).toBeNull();
    expect(windowReading(null, now).remaining).toBeNull();
  });
});
