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

const antigravity = ProviderDriverKind.make("antigravity");

function limitsAt(
  usedPercent: number,
  options?: {
    readonly checkedAt?: string;
    readonly credentialFingerprint?: string;
  },
): ServerProviderUsageLimits {
  return {
    checkedAt: options?.checkedAt ?? checkedAt,
    ...(options?.credentialFingerprint
      ? { credentialFingerprint: options.credentialFingerprint }
      : {}),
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

  it("uses the fresher usable snapshot from another instance proven to share the same account", () => {
    const coordinator: ServerProvider = {
      ...claudeInstance(limitsAt(15, { checkedAt: "2026-10-30T11:50:00.000Z" })),
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity_anticoordinator"),
      auth: { status: "authenticated", email: "User@Example.com" },
    };
    const worker: ServerProvider = {
      ...claudeInstance(limitsAt(45, { checkedAt: "2026-10-30T11:58:00.000Z" })),
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const resolved = resolveThreadDetailsLimits(
      coordinator.instanceId,
      null,
      [coordinator, worker],
      [],
      now,
    );
    expect(resolved?.kind === "instance" && resolved.limits.windows[0]?.usedPercent).toBe(45);
  });

  it("never replaces a needsUsageAccess prompt or merges different workspaces", () => {
    const needsAccess: ServerProvider = {
      ...claudeInstance({
        checkedAt: "2026-10-30T11:59:00.000Z",
        windows: [],
        needsUsageAccess: true,
        credentialFingerprint: "shared-fp",
      }),
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity_anticoordinator"),
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const sibling: ServerProvider = {
      ...claudeInstance(limitsAt(40, { credentialFingerprint: "shared-fp" })),
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const accessResult = resolveThreadDetailsLimits(
      needsAccess.instanceId,
      null,
      [needsAccess, sibling],
      [],
      now,
    );
    expect(accessResult?.kind === "instance" && accessResult.limits.needsUsageAccess).toBe(true);

    const orgA: ServerProvider = {
      ...claudeInstance(limitsAt(20, { checkedAt: "2026-10-30T11:50:00.000Z" })),
      instanceId: ProviderInstanceId.make("claude_a"),
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "org-a" },
    };
    const orgB: ServerProvider = {
      ...claudeInstance(limitsAt(80, { checkedAt: "2026-10-30T11:59:00.000Z" })),
      instanceId: ProviderInstanceId.make("claude_b"),
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "org-b" },
    };
    const orgAResult = resolveThreadDetailsLimits(orgA.instanceId, null, [orgA, orgB], [], now);
    expect(orgAResult?.kind === "instance" && orgAResult.limits.windows[0]?.usedPercent).toBe(20);
  });

  it("does not borrow a same-account sibling snapshot when the target instance is uninstalled or unavailable", () => {
    const healthy: ServerProvider = {
      ...claudeInstance(limitsAt(45, { checkedAt: "2026-10-30T11:58:00.000Z" })),
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const uninstalled: ServerProvider = {
      ...healthy,
      instanceId: ProviderInstanceId.make("antigravity_missing"),
      installed: false,
      usageLimits: undefined,
    };
    const unavailable: ServerProvider = {
      ...healthy,
      instanceId: ProviderInstanceId.make("antigravity_unavailable"),
      availability: "unavailable",
      usageLimits: undefined,
    };
    expect(
      resolveThreadDetailsLimits(uninstalled.instanceId, null, [uninstalled, healthy], [], now),
    ).toBeNull();
    expect(
      resolveThreadDetailsLimits(unavailable.instanceId, null, [unavailable, healthy], [], now),
    ).toBeNull();
  });
});

describe("usageLimitInstances", () => {
  function makeProvider(input: {
    readonly id: string;
    readonly driver?: ProviderDriverKind;
    readonly displayName?: string;
    readonly email?: string;
    readonly workspaceId?: string;
    readonly usageLimits?: ServerProviderUsageLimits | undefined;
    readonly enabled?: boolean;
    readonly installed?: boolean;
    readonly availability?: ServerProvider["availability"];
    readonly endpoint?: string;
  }): ServerProvider {
    const base = claudeInstance(input.usageLimits ?? limitsAt(10));
    return {
      ...base,
      instanceId: ProviderInstanceId.make(input.id),
      driver: input.driver ?? antigravity,
      enabled: input.enabled ?? true,
      installed: input.installed ?? true,
      ...(input.availability !== undefined ? { availability: input.availability } : {}),
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      auth: {
        status: "authenticated",
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
      },
      usageLimits: "usageLimits" in input ? input.usageLimits : base.usageLimits,
    };
  }

  it("lists coordinator and worker quotas first without merging unidentified instances of one driver", () => {
    const coordinator = makeProvider({
      id: "antigravity_anticoordinator",
      usageLimits: limitsAt(10),
    });
    const worker = makeProvider({ id: "codex", driver: codex, usageLimits: limitsAt(30) });
    const other = makeProvider({ id: "antigravity", usageLimits: limitsAt(60) });
    const providers = [
      other,
      claudeInstance(unsupported),
      worker,
      coordinator,
      makeProvider({ id: "disabled", usageLimits: limitsAt(80), enabled: false }),
    ];
    const instances = usageLimitInstances(
      providers,
      [],
      coordinator.instanceId,
      new Map([["codex", null]]),
    );
    expect(instances.map((entry) => entry.provider)).toEqual([coordinator, worker, other]);
    expect(
      instances.map(({ provider: { instanceId } }) => {
        const result = resolveThreadDetailsLimits(instanceId, null, providers, [], now);
        return result?.kind === "instance" && result.limits.windows[0]?.usedPercent;
      }),
    ).toEqual([10, 30, 60]);
  });

  it("merges same-account Antigravity instances into one card with Coordinator priority, freshest snapshot, and covered labels", () => {
    const regular = makeProvider({
      id: "antigravity",
      displayName: "Antigravity",
      email: "jaccob@example.com",
      usageLimits: limitsAt(42, { checkedAt: "2026-10-30T11:59:30.000Z" }),
    });
    const worker = makeProvider({
      id: "codex",
      driver: codex,
      displayName: "Codex",
      email: "jaccob@example.com",
      usageLimits: limitsAt(30),
    });
    const coordinator = makeProvider({
      id: "antigravity_anticoordinator",
      displayName: "Antigravity Coordinator",
      email: "JACCOB@example.com",
      usageLimits: limitsAt(15, { checkedAt: "2026-10-30T11:55:00.000Z" }),
    });
    const entries = usageLimitInstances(
      [regular, worker, coordinator],
      [],
      coordinator.instanceId,
      new Map([["codex", "gpt-5.4"]]),
      "gemini-3-pro",
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      key: "account:antigravity:jaccob@example.com",
      provider: regular,
      primaryProvider: coordinator,
      coveredProviders: [coordinator, regular],
      email: "JACCOB@example.com",
      instanceLabel: "Antigravity Coordinator · Antigravity",
      model: "gemini-3-pro",
    });
    expect(entries[1]).toMatchObject({
      key: "account:codex:jaccob@example.com",
      provider: worker,
      primaryProvider: worker,
      coveredProviders: [worker],
      instanceLabel: "Codex (codex)",
      model: "gpt-5.4",
    });
  });

  it("disambiguates covered instance names when merged instances share the same displayName", () => {
    const first = makeProvider({
      id: "antigravity_anticoordinator",
      displayName: "Antigravity",
      email: "same@example.com",
      usageLimits: limitsAt(20),
    });
    const second = makeProvider({
      id: "antigravity",
      displayName: "Antigravity",
      email: "same@example.com",
      usageLimits: limitsAt(20),
    });
    const [entry] = usageLimitInstances([second, first], [], first.instanceId, new Map());
    expect(entry?.instanceLabel).toBe(
      "Antigravity (antigravity_anticoordinator) · Antigravity (antigravity)",
    );
  });

  it("prefers usable quota windows over loading or probeFailed same-account instances while preserving Coordinator priority", () => {
    const sibling = makeProvider({
      id: "antigravity",
      displayName: "Antigravity",
      email: "same@example.com",
      usageLimits: limitsAt(55, { checkedAt: "2026-10-30T11:50:00.000Z" }),
    });
    const worker = makeProvider({
      id: "codex",
      driver: codex,
      displayName: "Codex",
      usageLimits: limitsAt(30),
    });
    const coordinatorProbeFailed = makeProvider({
      id: "antigravity_anticoordinator",
      displayName: "Antigravity Coordinator",
      email: "same@example.com",
      usageLimits: {
        checkedAt: "2026-10-30T11:59:59.000Z",
        windows: [],
        unavailable: { reason: "probeFailed", message: "Could not read limits." },
      },
    });
    const coordinatorLoading = makeProvider({
      id: "antigravity_anticoordinator",
      displayName: "Antigravity Coordinator",
      email: "same@example.com",
      usageLimits: undefined,
    });

    for (const coordinator of [coordinatorProbeFailed, coordinatorLoading]) {
      const entries = usageLimitInstances(
        [sibling, worker, coordinator],
        [],
        coordinator.instanceId,
        new Map([["codex", null]]),
      );
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        provider: sibling,
        primaryProvider: coordinator,
        coveredProviders: [coordinator, sibling],
        instanceLabel: "Antigravity Coordinator · Antigravity",
      });
      expect(entries[1]?.provider).toBe(worker);
    }
  });

  it("deduplicates by credentialFingerprint when email is absent and keeps distinct accounts separate", () => {
    const sharedA = makeProvider({
      id: "antigravity_anticoordinator",
      displayName: "Antigravity Coordinator",
      usageLimits: limitsAt(10, {
        checkedAt: "2026-10-30T11:50:00.000Z",
        credentialFingerprint: "fp-same",
      }),
    });
    const sharedB = makeProvider({
      id: "antigravity",
      displayName: "Antigravity",
      usageLimits: limitsAt(25, {
        checkedAt: "2026-10-30T11:59:00.000Z",
        credentialFingerprint: "fp-same",
      }),
    });
    const distinctFp = makeProvider({
      id: "antigravity_work",
      displayName: "Antigravity Work",
      usageLimits: limitsAt(80, { credentialFingerprint: "fp-other" }),
    });
    const distinctEmail = makeProvider({
      id: "antigravity_personal",
      displayName: "Antigravity Personal",
      email: "other@example.com",
      usageLimits: limitsAt(5),
    });

    const entries = usageLimitInstances(
      [sharedB, distinctFp, distinctEmail, sharedA],
      [],
      sharedA.instanceId,
      new Map(),
    );
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      key: "account:antigravity:credential:fp-same",
      provider: sharedB,
      primaryProvider: sharedA,
      instanceLabel: "Antigravity Coordinator · Antigravity",
    });
    expect(entries.slice(1).map((entry) => entry.provider.instanceId)).toEqual([
      distinctFp.instanceId,
      distinctEmail.instanceId,
    ]);
  });

  it("keeps different workspaces on the same email separate", () => {
    const orgA = makeProvider({
      id: "claude_a",
      driver: claude,
      displayName: "Claude Org A",
      email: "dev@example.com",
      workspaceId: "org-a",
      usageLimits: limitsAt(20),
    });
    const orgB = makeProvider({
      id: "claude_b",
      driver: claude,
      displayName: "Claude Org B",
      email: "dev@example.com",
      workspaceId: "org-b",
      usageLimits: limitsAt(70),
    });
    const entries = usageLimitInstances([orgA, orgB], [], orgA.instanceId, new Map());
    expect(entries.map((entry) => entry.provider.instanceId)).toEqual([
      orgA.instanceId,
      orgB.instanceId,
    ]);
  });

  it("keeps needsUsageAccess prompts independent instead of swallowing them into a same-account card", () => {
    const ready = makeProvider({
      id: "antigravity",
      displayName: "Antigravity",
      email: "same@example.com",
      usageLimits: limitsAt(30, { credentialFingerprint: "fp-same" }),
    });
    const needsAccess = makeProvider({
      id: "antigravity_anticoordinator",
      displayName: "Antigravity Coordinator",
      email: "same@example.com",
      usageLimits: {
        checkedAt,
        windows: [],
        needsUsageAccess: true,
        credentialFingerprint: "fp-same",
      },
    });
    const entries = usageLimitInstances(
      [ready, needsAccess],
      [],
      needsAccess.instanceId,
      new Map(),
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]?.provider).toBe(needsAccess);
    expect(entries[0]?.key).toBe("instance:antigravity_anticoordinator");
    expect(entries[1]?.provider).toBe(ready);
  });

  it("keeps an HTTP-only quota on its linked instance, avoids merging HTTP-linked instances, and hides empty instances", () => {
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
    expect(
      usageLimitInstances([other, linked], [source], other.instanceId, new Map()).map(
        (entry) => entry.provider,
      ),
    ).toEqual([linked]);
    expect(usageLimitInstances([other, linked], [], other.instanceId, new Map())).toEqual([]);

    const linkedWithEmail = makeProvider({
      id: "claude_http",
      driver: claude,
      email: "same@example.com",
      usageLimits: limitsAt(10),
    });
    const nativeWithEmail = makeProvider({
      id: "claude_native",
      driver: claude,
      email: "same@example.com",
      usageLimits: limitsAt(20),
    });
    const httpForLinked: UsageLimitSourceSnapshot = {
      ...hub("Gateway", []),
      kind: "http",
      quotaAccounts: [
        {
          id: "quota-http",
          label: "Gateway",
          providerInstanceId: linkedWithEmail.instanceId,
          windows: limitsAt(40).windows,
        },
      ],
    };
    const entries = usageLimitInstances(
      [linkedWithEmail, nativeWithEmail],
      [httpForLinked],
      linkedWithEmail.instanceId,
      new Map(),
    );
    expect(entries.map((entry) => entry.provider.instanceId)).toEqual([
      linkedWithEmail.instanceId,
      nativeWithEmail.instanceId,
    ]);
  });

  it("keeps hub-pool-backed instances independent from native instances", () => {
    const hubBacked = makeProvider({
      id: "claude_hub",
      driver: claude,
      email: "same@example.com",
      endpoint: "http://127.0.0.1:8317",
      usageLimits: unsupported,
    });
    const native = makeProvider({
      id: "claude_native",
      driver: claude,
      email: "same@example.com",
      usageLimits: limitsAt(35),
    });
    const sources = [hub("Hub", [{ id: "a.json", limits: limitsAt(15) }])];
    const entries = usageLimitInstances(
      [hubBacked, native],
      sources,
      hubBacked.instanceId,
      new Map(),
    );
    expect(entries.map((entry) => entry.provider.instanceId)).toEqual([
      hubBacked.instanceId,
      native.instanceId,
    ]);
  });

  it("never merges a hub-routed instance into a same-email native card when usageLimits are missing or the hub failed", () => {
    const native = makeProvider({
      id: "claude_native",
      driver: claude,
      displayName: "Claude Native",
      email: "same@example.com",
      usageLimits: limitsAt(35),
    });
    const hubLoading = makeProvider({
      id: "claude_hub_loading",
      driver: claude,
      displayName: "Claude Hub",
      email: "same@example.com",
      endpoint: "http://127.0.0.1:8317",
      usageLimits: undefined,
    });
    const hubProbeFailed = makeProvider({
      id: "claude_hub_failed",
      driver: claude,
      displayName: "Claude Hub",
      email: "same@example.com",
      endpoint: "http://127.0.0.1:8317",
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed", message: "Hub unreachable" },
      },
    });
    const erroredHub: UsageLimitSourceSnapshot = {
      ...hub("Hub", []),
      error: "Connection refused",
    };

    for (const hubInstance of [hubLoading, hubProbeFailed]) {
      const entries = usageLimitInstances(
        [native, hubInstance],
        [erroredHub],
        hubInstance.instanceId,
        new Map(),
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        provider: native,
        primaryProvider: native,
        coveredProviders: [native],
        instanceLabel: "Claude Native (claude_native)",
      });
    }
  });

  it("excludes uninstalled or unavailable instances from merging into a same-account card", () => {
    const healthy = makeProvider({
      id: "antigravity",
      displayName: "Antigravity",
      email: "same@example.com",
      usageLimits: limitsAt(40),
    });
    const uninstalled = makeProvider({
      id: "antigravity_missing",
      displayName: "Antigravity Missing",
      email: "same@example.com",
      installed: false,
      usageLimits: undefined,
    });
    const unavailable = makeProvider({
      id: "antigravity_unavailable",
      displayName: "Antigravity Unavailable",
      email: "same@example.com",
      availability: "unavailable",
      usageLimits: undefined,
    });
    const entries = usageLimitInstances(
      [healthy, uninstalled, unavailable],
      [],
      unavailable.instanceId,
      new Map(),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      provider: healthy,
      primaryProvider: healthy,
      coveredProviders: [healthy],
      instanceLabel: "Antigravity (antigravity)",
    });
  });
});
