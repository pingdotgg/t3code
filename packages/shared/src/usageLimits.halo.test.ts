import {
  EnvironmentId,
  ProviderDriverKind,
  type UsageLimitSourceAccount,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { collectLimitAccounts, collectHttpQuotaSources } from "./usageLimits.ts";

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

describe("hub source tracking and HTTP quota raw labels", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";

  it("carries sourceEnvironmentIds on hub accounts and merges them across environments", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const hubAccount: UsageLimitSourceAccount = {
      id: "hub-a.json",
      driver: claude,
      email: "hub@example.com",
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 25 }] },
    };
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy" as const,
                label: "Shared Hub",
                endpoint: "http://hub:8317",
                checkedAt,
                accounts: [hubAccount],
              },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy" as const,
                label: "Shared Hub",
                endpoint: "http://hub:8317",
                checkedAt,
                accounts: [hubAccount],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.environments).toEqual([]);
    expect(account?.sourceEnvironmentIds).toEqual(["env-a", "env-b"]);
  });

  it("exposes unprefixed rawLabel on HTTP quota sources when multiple environments are present", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Antigravity Mac" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("custom-feed"),
                kind: "http" as const,
                label: "Custom Feed",
                checkedAt,
                accounts: [],
                quotaAccounts: [
                  {
                    id: "acct-1",
                    label: "Main",
                    windows: [{ ...window, usedPercent: 10 }],
                  },
                ],
              },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [] },
        },
      ],
    ]);
    const [source] = collectHttpQuotaSources(input);
    expect(source?.label).toBe("Antigravity Mac · Custom Feed");
    expect(source?.rawLabel).toBe("Custom Feed");
  });
});
