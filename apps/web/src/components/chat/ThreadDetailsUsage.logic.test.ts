import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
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

describe("resolveThreadHttpQuotas", () => {
  it("returns quota windows for every provider bound to a shared account", () => {
    const window = {
      id: "daily",
      kind: "other" as const,
      label: "Daily",
      usedPercent: 35,
    };
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("http-quota"),
      kind: "http",
      label: "Quota",
      checkedAt,
      accounts: [],
      quotaAccounts: [
        {
          id: "shared",
          label: "Shared quota",
          providerInstanceId: ProviderInstanceId.make("claude"),
          providerInstanceIds: [
            ProviderInstanceId.make("claude"),
            ProviderInstanceId.make("codex"),
            ProviderInstanceId.make("gemini"),
          ],
          windows: [window],
        },
        {
          id: "legacy",
          label: "Legacy quota",
          providerInstanceId: ProviderInstanceId.make("legacy"),
          windows: [{ ...window, id: "monthly" }],
        },
      ],
    };
    for (const providerId of ["claude", "codex", "gemini"]) {
      expect(resolveThreadHttpQuotas(ProviderInstanceId.make(providerId), [source])).toEqual([
        {
          key: JSON.stringify(["http-quota", "shared", "daily"]),
          accountLabel: "Shared quota",
          window,
        },
      ]);
    }
    expect(
      resolveThreadHttpQuotas(ProviderInstanceId.make("legacy"), [source]).map(
        (entry) => entry.window.id,
      ),
    ).toEqual(["monthly"]);
    expect(resolveThreadHttpQuotas(ProviderInstanceId.make("unbound"), [source])).toEqual([]);
  });
});

describe("resolveThreadDetailsLimits", () => {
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
