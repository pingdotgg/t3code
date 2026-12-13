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
  usageLimitInstances,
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

it("lists coordinator and worker quotas first without merging instances of one driver", () => {
  const provider = (id: string, used: number) => ({
    ...claudeInstance(limitsAt(used)),
    driver: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make(id),
  });
  const coordinator = provider("antigravity_anticoordinator", 10);
  const worker = { ...provider("codex", 30), driver: codex };
  const other = provider("antigravity", 60);
  const providers = [
    other,
    claudeInstance(unsupported),
    worker,
    coordinator,
    { ...provider("disabled", 80), enabled: false },
  ];
  const instances = usageLimitInstances(
    providers,
    [],
    coordinator.instanceId,
    new Map([["codex", null]]),
  );
  expect(instances).toEqual([coordinator, worker, other]);
  expect(
    instances.map(({ instanceId }) => {
      const result = resolveThreadDetailsLimits(instanceId, null, providers, [], now);
      return result?.kind === "instance" && result.limits.windows[0]?.usedPercent;
    }),
  ).toEqual([10, 30, 60]);
});

it("keeps an HTTP-only quota on its linked instance and hides empty instances", () => {
  const linked = claudeInstance(unsupported);
  const other = { ...linked, instanceId: ProviderInstanceId.make("other") };
  const source: UsageLimitSourceSnapshot = {
    ...hub("Gateway", []),
    kind: "http",
    quotaAccounts: [
      {
        id: "quota",
        label: "Gateway",
        providerInstanceId: linked.instanceId,
        windows: limitsAt(25).windows,
      },
    ],
  };
  expect(usageLimitInstances([other, linked], [source], other.instanceId, new Map())).toEqual([
    linked,
  ]);
  expect(usageLimitInstances([other, linked], [], other.instanceId, new Map())).toEqual([]);
});
