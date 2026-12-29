import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import { poolSources, resolveThreadDetailsLimits } from "./ThreadDetailsUsage.logic";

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
  readonly email?: string;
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
      ...(account.email ? { email: account.email } : {}),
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

  it("uses the freshest reading for the same account across instances, hubs, and connected environments", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const staleAt = "2026-10-30T11:50:00.000Z";
    const freshAt = "2026-10-30T11:59:00.000Z";
    const codexA = ProviderInstanceId.make("codex-a");
    const codexB = ProviderInstanceId.make("codex-b");
    const makeCodex = (
      id: ProviderInstanceId,
      at: string,
      usedPercent: number,
      workspaceId = "ws-1",
    ): ServerProvider => ({
      ...claudeInstance({ ...limitsAt(usedPercent), checkedAt: at }),
      instanceId: id,
      driver: codex,
      auth: { status: "authenticated", email: "user@example.com", workspaceId },
      checkedAt: at,
    });
    const stale = makeCodex(codexA, staleAt, 1);
    const freshSibling = makeCodex(codexB, freshAt, 80);

    // Same environment, fresher sibling instance
    const siblingResolved = resolveThreadDetailsLimits(
      codexA,
      null,
      [stale, freshSibling],
      [],
      now,
    );
    expect(siblingResolved).toMatchObject({
      kind: "instance",
      limits: { checkedAt: freshAt, windows: [{ usedPercent: 80 }] },
    });

    // Connected environment with fresher reading
    const presentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [stale], usageLimitSources: [] },
        },
      ],
      [
        envB,
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: { providers: [freshSibling], usageLimitSources: [] },
        },
      ],
    ]);
    const crossEnvResolved = resolveThreadDetailsLimits(codexA, null, [stale], [], now, {
      environmentId: envA,
      presentations,
    });
    expect(crossEnvResolved).toMatchObject({
      kind: "instance",
      limits: { checkedAt: freshAt, windows: [{ usedPercent: 80 }] },
    });
  });

  it("keeps hub-pool members distinct when two environments share an instance id", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const sharedCodexId = ProviderInstanceId.make("codex");
    const hubCodexId = ProviderInstanceId.make("codex_hub");
    const weeklyAt = (usedPercent: number): ServerProviderUsageLimits => ({
      checkedAt,
      windows: [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          windowDurationMins: 7 * 24 * 60,
          resetsAt: "2026-11-06T12:00:00.000Z",
        },
      ],
    });
    const codexHub: ServerProvider = {
      ...claudeInstance(unsupported),
      instanceId: hubCodexId,
      driver: codex,
      auth: { status: "authenticated", endpoint: "http://127.0.0.1:8317" },
    };
    const nativeA: ServerProvider = {
      ...claudeInstance(weeklyAt(10)),
      instanceId: sharedCodexId,
      driver: codex,
      auth: { status: "authenticated", email: "a@x.com" },
    };
    const nativeB: ServerProvider = {
      ...claudeInstance(weeklyAt(90)),
      instanceId: sharedCodexId,
      driver: codex,
      auth: { status: "authenticated", email: "b@x.com" },
    };
    const sources = [
      hub("Hub", [
        { id: "a.json", driver: codex, email: "a@x.com", limits: weeklyAt(10) },
        { id: "b.json", driver: codex, email: "b@x.com", limits: weeklyAt(90) },
      ]),
    ];
    const presentations = new Map([
      [
        envA,
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [codexHub, nativeA], usageLimitSources: sources },
        },
      ],
      [
        envB,
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: { providers: [nativeB], usageLimitSources: [] },
        },
      ],
    ]);

    const resolved = resolveThreadDetailsLimits(
      hubCodexId,
      null,
      [codexHub, nativeA],
      sources,
      now,
      { environmentId: envA, presentations },
    );
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind !== "pool") return;
    expect(resolved.windows).toHaveLength(1);
    const weekly = resolved.windows[0]!;
    expect(weekly.remainingPercent).toBe(50);
    expect(
      weekly.columns.map((column) => ({
        key: column.account.key,
        email: column.account.email,
        usedPercent: column.window?.usedPercent,
      })),
    ).toEqual([
      { key: "env-a:codex", email: "a@x.com", usedPercent: 10 },
      { key: "env-b:codex", email: "b@x.com", usedPercent: 90 },
    ]);
  });

  it("pools hub accounts when a hub-routed instance fails its own probe despite reporting an account email", () => {
    const probeFailed: ServerProviderUsageLimits = {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed" },
    };
    const hubClaude: ServerProvider = {
      ...claudeInstance(probeFailed),
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        label: "Custom API endpoint",
        endpoint: "http://127.0.0.1:8317",
        email: "a@x.com",
      },
    };
    const sources = [
      hub("Hub", [
        { id: "a.json", email: "a@x.com", limits: limitsAt(10) },
        { id: "b.json", email: "b@x.com", limits: limitsAt(90) },
      ]),
    ];

    const resolved = resolveThreadDetailsLimits(instanceId, null, [hubClaude], sources, now);
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind !== "pool") return;
    expect(resolved.windows).toHaveLength(1);
    expect(resolved.windows[0]).toMatchObject({
      usedPercent: 50,
      remainingPercent: 50,
    });
    expect(resolved.windows[0]?.members).toHaveLength(2);
  });
});
