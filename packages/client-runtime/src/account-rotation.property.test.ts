import { describe, expect, it } from "vite-plus/test";
import type {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";

import {
  chooseRotatedProviderInstance,
  resolveAccountIdentities,
  type AccountIdentityInput,
} from "./account-rotation.ts";

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function shuffle<T>(items: ReadonlyArray<T>, rand: () => number): Array<T> {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function makeProvider(input: {
  readonly id: string;
  readonly email?: string;
  readonly workspaceId?: string;
  readonly usedPercent: number;
  readonly resetAt?: string;
  readonly authenticated?: boolean;
}): ServerProvider {
  const window: ServerProviderUsageWindow = {
    id: "five_hour",
    kind: "session",
    label: "Session",
    usedPercent: input.usedPercent,
    resetsAt: input.resetAt ?? "2026-11-29T05:00:00.000Z",
  };
  return {
    instanceId: input.id as ProviderInstanceId,
    driver: "claudeAgent",
    displayName: input.id,
    enabled: true,
    installed: true,
    status: "ready",
    checkedAt: "2026-11-28T23:00:00.000Z",
    auth: {
      status: input.authenticated === false ? "unauthenticated" : "authenticated",
      ...(input.email ? { email: input.email } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    },
    models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    usageLimits: {
      status: "ok",
      checkedAt: "2026-11-28T23:00:00.000Z",
      windows: [window],
    },
  } as unknown as ServerProvider;
}

describe("account-rotation property tests", () => {
  it("alias deduplication (resolveAccountIdentities) is order-independent across arbitrary permutations", () => {
    const emails = ["alice@example.com", "bob@example.com", undefined];
    const workspaces = ["ws-1", "ws-2", undefined];
    const fingerprints = ["fp-1", "fp-2", undefined];

    for (let seed = 1; seed <= 80; seed += 1) {
      const rand = makeRng(seed * 6151);
      const count = 2 + Math.floor(rand() * 10);
      const drivers: ReadonlyArray<ProviderDriverKind> = [
        "claudeAgent" as ProviderDriverKind,
        "codex" as ProviderDriverKind,
      ];
      const accounts: Array<AccountIdentityInput> = Array.from({ length: count }, (_, i) => ({
        instanceId: `inst-${i}` as ProviderInstanceId,
        driver: drivers[Math.floor(rand() * drivers.length)]!,
        email: emails[Math.floor(rand() * emails.length)],
        workspaceId: workspaces[Math.floor(rand() * workspaces.length)],
        credentialFingerprint: fingerprints[Math.floor(rand() * fingerprints.length)],
      }));

      const baseline = resolveAccountIdentities(accounts);
      for (let p = 0; p < 5; p += 1) {
        const permuted = shuffle(accounts, rand);
        const resolved = resolveAccountIdentities(permuted);
        expect(resolved.size).toBe(baseline.size);
        for (const [id, identity] of baseline) {
          expect(resolved.get(id)).toBe(identity);
        }
      }
    }
  });

  it("never selects an exhausted account when at least one healthy eligible account exists", () => {
    const envId = "env-1" as EnvironmentId;
    const now = Date.parse("2026-11-28T23:00:00.000Z");

    for (let seed = 1; seed <= 100; seed += 1) {
      const rand = makeRng(seed * 9973);
      const count = 2 + Math.floor(rand() * 6);
      const providers = Array.from({ length: count }, (_, i) =>
        makeProvider({
          id: `acct-${i}`,
          email: `user-${i}@example.com`,
          usedPercent: rand() < 0.5 ? 100 : Math.floor(rand() * 95),
        }),
      );
      const eligible = new Set(providers.map((p) => p.instanceId));
      const healthyIds = new Set(
        providers
          .filter((p) => (p.usageLimits?.windows?.[0]?.usedPercent ?? 0) < 100)
          .map((p) => p.instanceId),
      );
      if (healthyIds.size === 0) continue;

      const selected = providers[Math.floor(rand() * providers.length)]!;
      const chosen = chooseRotatedProviderInstance({
        selection: { instanceId: selected.instanceId, model: "claude-sonnet-4-6" },
        environmentId: envId,
        providers,
        eligibleInstanceIds: eligible,
        threads: [],
        now,
      });

      expect(healthyIds.has(chosen)).toBe(true);
    }
  });

  it("keeps the selected/held account stable on ties and never rotates unmarked accounts", () => {
    const envId = "env-1" as EnvironmentId;
    const now = Date.parse("2026-11-28T23:00:00.000Z");

    for (let seed = 1; seed <= 50; seed += 1) {
      const rand = makeRng(seed * 4099);
      const used = Math.floor(rand() * 80);
      const providers = Array.from({ length: 4 }, (_, i) =>
        makeProvider({
          id: `tie-${i}`,
          email: `tie-${i}@example.com`,
          usedPercent: used,
        }),
      );
      const eligible = new Set(providers.map((p) => p.instanceId));
      const held = providers[Math.floor(rand() * providers.length)]!;

      // Equal usage + equal recency => held account stays stable
      const chosen = chooseRotatedProviderInstance({
        selection: { instanceId: held.instanceId, model: "claude-sonnet-4-6" },
        environmentId: envId,
        providers,
        eligibleInstanceIds: eligible,
        threads: [],
        now,
      });
      expect(chosen).toBe(held.instanceId);

      // Unmarked account is never rotated away from even if exhausted
      const exhaustedUnmarked = makeProvider({
        id: "unmarked",
        email: "unmarked@example.com",
        usedPercent: 100,
      });
      const keptUnmarked = chooseRotatedProviderInstance({
        selection: { instanceId: exhaustedUnmarked.instanceId, model: "claude-sonnet-4-6" },
        environmentId: envId,
        providers: [exhaustedUnmarked, ...providers],
        eligibleInstanceIds: eligible,
        threads: [],
        now,
      });
      expect(keptUnmarked).toBe(exhaustedUnmarked.instanceId);
    }
  });
});
