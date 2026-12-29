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
});
