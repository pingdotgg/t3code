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

  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const email = "user@example.com";
  const stale = { ...limitsAt(10), checkedAt: "2026-10-30T11:50:00.000Z" };
  const login = (used: number, workspaceId?: string): ServerProvider => ({
    ...claudeInstance(limitsAt(used)),
    instanceId: ProviderInstanceId.make(workspaceId ?? "other"),
    auth: { status: "authenticated", email, ...(workspaceId && { workspaceId }) },
  });
  const connected = (
    providers: readonly ServerProvider[],
    usageLimitSources: readonly UsageLimitSourceSnapshot[] = [],
  ) => ({
    environmentId: envA,
    presentations: new Map([
      [
        envB,
        { entry: { target: { label: "Laptop" } }, serverConfig: { providers, usageLimitSources } },
      ],
    ]),
  });

  it("uses a fresher reading of the same workspace locally or on a connected environment", () => {
    const fresh = login(80, "personal");
    const selected = { ...fresh, instanceId, usageLimits: stale };
    const expected = { kind: "instance", limits: fresh.usageLimits };
    expect(resolveThreadDetailsLimits(instanceId, null, [selected, fresh], [], now)).toEqual(
      expected,
    );
    expect(
      resolveThreadDetailsLimits(instanceId, null, [selected], [], now, connected([fresh])),
    ).toEqual(expected);
  });

  const endpoint = "https://hub.example.com";
  const routed = {
    ...claudeInstance(unsupported),
    auth: { status: "authenticated", type: "customEndpoint", endpoint },
  } as const;
  const remoteHub = (label: string, accounts: readonly HubAccountInput[]) => ({
    ...hub(label, accounts, endpoint),
    endpoint,
  });
  const localHub = remoteHub("Hub", [
    { id: "a.json", email, models: ["opus"], limits: stale },
    { id: "b.json", email: "other@example.com", models: ["sonnet"], limits: limitsAt(50) },
  ]);
  const refreshed = remoteHub("Remote", [
    { id: "a.json", email, limits: limitsAt(100) },
    { id: "c.json", email: "extra@example.com", limits: limitsAt(30) },
  ]);
  const probeFailed: ServerProviderUsageLimits = {
    checkedAt: stale.checkedAt,
    windows: [],
    unavailable: { reason: "probeFailed" },
  };

  it.each([
    ["the same remote hub", localHub, connected([], [refreshed]), 0],
    [
      "a failed local reading",
      remoteHub("Hub", [{ id: "a.json", email, models: ["opus"], limits: probeFailed }]),
      connected([], [refreshed]),
      0,
    ],
    [
      "a filename reused by another driver",
      remoteHub("Hub", [{ id: "seat.json", models: ["opus"], limits: stale }]),
      connected(
        [],
        [
          remoteHub("Remote", [
            {
              id: "seat.json",
              driver: ProviderDriverKind.make("cursor"),
              models: ["grok"],
              limits: limitsAt(95),
            },
          ]),
        ],
      ),
      90,
    ],
    ["the only known organization", localHub, connected([login(80, "org-a")]), 20],
    [
      "ambiguous organizations",
      localHub,
      connected([login(100), login(50, "org-a"), login(80, "org-b")]),
      90,
    ],
  ] as const)(
    "restricts the model route using all reports for %s",
    (_, local, options, remainingPercent) => {
      const result = resolveThreadDetailsLimits(
        instanceId,
        "opus",
        [routed],
        [local],
        now,
        options,
      );
      expect(result).toMatchObject({
        kind: "pool",
        windows: [{ remainingPercent, members: [expect.anything()] }],
      });
    },
  );

  it("keeps hub-pool members distinct when two environments share an instance id", () => {
    const native = (email: string, used: number): ServerProvider => ({
      ...login(used),
      instanceId: ProviderInstanceId.make("codex"),
      driver: codex,
      auth: { status: "authenticated", email },
    });
    const codexHub = { ...routed, driver: codex };
    const sources = [
      remoteHub("Hub", [
        { id: "a.json", driver: codex, email: "a@x.com", limits: stale },
        { id: "b.json", driver: codex, email: "b@x.com", limits: stale },
      ]),
    ];
    const resolved = resolveThreadDetailsLimits(
      instanceId,
      null,
      [codexHub, native("a@x.com", 10)],
      sources,
      now,
      connected([native("b@x.com", 90)]),
    );
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind !== "pool") return;
    expect(resolved.windows).toHaveLength(1);
    const pool = resolved.windows[0]!;
    expect(pool.remainingPercent).toBe(50);
    expect(
      pool.columns.map((column) => ({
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
    const hubClaude = {
      ...routed,
      auth: { ...routed.auth, email: "a@x.com" },
      usageLimits: probeFailed,
    };
    const sources = [
      remoteHub("Hub", [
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
