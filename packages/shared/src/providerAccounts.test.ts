import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  compareRoutingPriority,
  detectProviderAccountBilling,
  isApiSpendingBlocked,
  resolveProviderAccountBilling,
  resolveProviderAccountFacts,
  resolveProviderAccountStatus,
} from "./providerAccounts.ts";

const snapshot = (
  driver: string,
  auth: ServerProvider["auth"],
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth,
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const config = (overrides: Partial<ProviderInstanceConfig> = {}): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make("claudeAgent"),
  ...overrides,
});

describe("detectProviderAccountBilling", () => {
  it.each([
    ["claudeAgent", "apiKey", "api"],
    ["claudeAgent", "bedrock", "api"],
    ["claudeAgent", "max", "subscription"],
    ["claudeAgent", "customEndpoint", undefined],
    ["codex", "apiKey", "api"],
    ["codex", "amazonBedrock", "api"],
    ["codex", "gcp", "api"],
    ["codex", "chatgpt", "subscription"],
    ["kiro", "api_key", "api"],
    ["cursor", "api-key", "api"],
    ["cursor", "browser", undefined],
    ["opencode", "opencode", undefined],
  ] as const)("%s %s is %s", (driver, type, expected) => {
    expect(detectProviderAccountBilling(driver, { status: "authenticated", type })).toBe(expected);
  });

  it("says nothing for a signed-out account", () => {
    expect(
      detectProviderAccountBilling("claudeAgent", { status: "unauthenticated", type: "apiKey" }),
    ).toBeUndefined();
  });
});

describe("billing and spending", () => {
  it("prefers the sign-in over the user's answer", () => {
    expect(
      resolveProviderAccountBilling({
        driver: "claudeAgent",
        snapshot: snapshot("claudeAgent", { status: "authenticated", type: "apiKey" }),
        config: config({ billing: "subscription" }),
      }),
    ).toEqual({ billing: "api", source: "detected" });
  });

  it("uses the user's answer when the sign-in does not say", () => {
    expect(
      resolveProviderAccountBilling({ driver: "opencode", config: config({ billing: "api" }) }),
    ).toEqual({ billing: "api", source: "declared" });
    expect(resolveProviderAccountBilling({ driver: "opencode" })).toEqual({ billing: "unknown" });
  });

  it("blocks an API account until spending is authorized, and again once revoked", () => {
    const api = { billing: "api" } as const;
    expect(isApiSpendingBlocked(api, undefined)).toBe(true);
    expect(isApiSpendingBlocked(api, config())).toBe(true);
    expect(isApiSpendingBlocked(api, config({ apiSpendingAuthorized: true }))).toBe(false);
    expect(isApiSpendingBlocked(api, config({ apiSpendingAuthorized: false }))).toBe(true);
  });

  it("never blocks a subscription or an unknown account", () => {
    expect(isApiSpendingBlocked({ billing: "subscription" }, undefined)).toBe(false);
    expect(isApiSpendingBlocked({ billing: "unknown" }, undefined)).toBe(false);
  });

  it("keeps routing eligibility, priority and spending independent", () => {
    const apiKey = snapshot("claudeAgent", { status: "authenticated", type: "apiKey" });
    const eligible = resolveProviderAccountFacts({
      instanceId: ProviderInstanceId.make("claude_api"),
      driver: "claudeAgent",
      config: config({ autoRouting: true, routingPriority: 0 }),
      snapshot: apiKey,
    });
    expect(eligible).toMatchObject({
      autoRouting: true,
      spendingBlocked: true,
      routingPriority: 0,
    });
    const authorized = resolveProviderAccountFacts({
      instanceId: ProviderInstanceId.make("claude_api"),
      driver: "claudeAgent",
      config: config({ apiSpendingAuthorized: true }),
      snapshot: apiKey,
    });
    expect(authorized).toMatchObject({ autoRouting: false, spendingBlocked: false });
    expect(authorized.routingPriority).toBeUndefined();
  });

  it("defaults a new account to ineligible and unauthorized", () => {
    const facts = resolveProviderAccountFacts({
      instanceId: ProviderInstanceId.make("claude_new"),
      driver: "claudeAgent",
      config: undefined,
      snapshot: undefined,
    });
    expect(facts).toMatchObject({
      autoRouting: false,
      apiSpendingAuthorized: false,
      status: "checking",
      lastUsedAt: undefined,
      planLabel: undefined,
    });
  });
});

describe("resolveProviderAccountStatus", () => {
  const signedIn = snapshot("claudeAgent", { status: "authenticated", type: "max" });
  it("tells disabled apart from signed out", () => {
    expect(resolveProviderAccountStatus(config({ enabled: false }), signedIn)).toBe("disabled");
    expect(
      resolveProviderAccountStatus(
        undefined,
        snapshot("claudeAgent", { status: "unauthenticated" }),
      ),
    ).toBe("signedOut");
    expect(resolveProviderAccountStatus(undefined, signedIn)).toBe("connected");
  });

  it("reports an exhausted limit as restricted and a missing CLI as unavailable", () => {
    expect(
      resolveProviderAccountStatus(undefined, {
        ...signedIn,
        usageLimits: {
          checkedAt: "2026-01-01T00:00:00.000Z",
          windows: [{ id: "w", kind: "weekly", label: "Weekly", usedPercent: 100 }],
        },
      }),
    ).toBe("restricted");
    expect(resolveProviderAccountStatus(undefined, { ...signedIn, installed: false })).toBe(
      "unavailable",
    );
  });
});

it("orders prioritized accounts first, lowest number first", () => {
  const rows = [
    { id: "a" },
    { id: "b", routingPriority: 2 },
    { id: "c", routingPriority: 0 },
    { id: "d" },
  ];
  expect(rows.toSorted(compareRoutingPriority).map((row) => row.id)).toEqual(["c", "b", "a", "d"]);
});
