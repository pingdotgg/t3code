import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
} from "../usageLimits.ts";

const now = Date.parse("2026-11-29T00:00:00.000Z");
const checkedAt = "2026-11-29T00:00:00.000Z";
const antigravity = ProviderDriverKind.make("antigravity");
const claude = ProviderDriverKind.make("claudeAgent");

describe("Antigravity pooled usage limit helpers", () => {
  it("orders Gemini windows before shared Claude and GPT windows, with 5-hour before weekly", () => {
    const presentations = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Local" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy" as const,
                label: "hub",
                checkedAt,
                accounts: [
                  {
                    id: "ag-1",
                    driver: antigravity,
                    label: "ag-1",
                    usageLimits: {
                      checkedAt,
                      windows: [
                        {
                          id: "3p-weekly",
                          kind: "weekly" as const,
                          label: "Claude & GPT (shared) · Weekly",
                          usedPercent: 10,
                        },
                        {
                          id: "3p-5h",
                          kind: "session" as const,
                          label: "Claude & GPT (shared) · 5-hour",
                          usedPercent: 20,
                        },
                        {
                          id: "gemini-weekly",
                          kind: "weekly" as const,
                          label: "Gemini · Weekly",
                          usedPercent: 50,
                        },
                        {
                          id: "gemini-5h",
                          kind: "session" as const,
                          label: "Gemini · 5-hour",
                          usedPercent: 5,
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);

    const [pool] = collectLimitPools(collectLimitAccounts(presentations), now);
    expect(pool).toBeDefined();
    expect(displayLimitWindows(pool!).map((window) => window.id)).toEqual([
      "gemini-5h",
      "gemini-weekly",
      "3p-5h",
      "3p-weekly",
    ]);
  });

  it("filters Antigravity windows by model family in /usage-limits reports", () => {
    const instanceId = ProviderInstanceId.make("claude-hub");
    const claudeProvider: ServerProvider = {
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
        endpoint: "http://snapshot.test:8317",
      },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
    };
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "hub",
      origin: "http://snapshot.test:8317",
      checkedAt,
      accounts: [
        {
          id: "ag-1",
          driver: antigravity,
          models: ["claude-sonnet-4-6", "gemini-4-carbon"],
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "3p-5h",
                kind: "session",
                label: "Claude & GPT (shared) · 5-hour",
                usedPercent: 40,
              },
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini · 5-hour",
                usedPercent: 80,
              },
              {
                id: "gemini-carbon-5h",
                kind: "session",
                label: "Gemini Carbon · 5-hour",
                usedPercent: 10,
              },
            ],
          },
        },
      ],
    };

    const report = collectProviderUsageLimits(
      instanceId,
      [claudeProvider],
      [source],
      now,
      "claude-sonnet-4-6",
    );
    const hubAccount = report?.accounts.find((account) => account.id === "hub:ag-1");
    expect(hubAccount?.limits.windows.map((window) => window.id)).toEqual(["3p-5h"]);
  });
});
