import { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { accountShortLabel } from "./UsageLimitsPooled";

function makeAccount(key: string, displayName: string | null): LimitAccount {
  return {
    key,
    driver: ProviderDriverKind.make("codex"),
    displayName,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [{ environmentId: EnvironmentId.make("primary"), label: "local" }],
    sourceLabel: null,
    redeem: null,
    limits: {
      provider: "codex",
      status: "ready",
      capturedAt: "2026-12-17T00:00:00.000Z",
      windows: [],
    },
  };
}

describe("accountShortLabel", () => {
  it("resolves numbered sibling subscriptions to short initials like C4", () => {
    const accounts = [
      makeAccount("c1", "Codex 1"),
      makeAccount("c2", "Codex 2"),
      makeAccount("c3", "Codex 3"),
      makeAccount("c4", "Codex 4"),
      makeAccount("c5", "Codex 5"),
      makeAccount("c6", "Codex 6"),
    ];

    expect(accounts.map((account) => accountShortLabel(account, accounts))).toEqual([
      "C1",
      "C2",
      "C3",
      "C4",
      "C5",
      "C6",
    ]);
  });

  it("distinguishes siblings with shared leading words", () => {
    const accounts = [makeAccount("a", "Codex Team Alpha"), makeAccount("b", "Codex Team Beta")];

    expect(accounts.map((account) => accountShortLabel(account, accounts))).toEqual(["AL", "BE"]);
  });

  it("returns null when an account has no displayName", () => {
    const account = makeAccount("anon", null);
    expect(accountShortLabel(account, [account])).toBeNull();
  });
});
