import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  driverProviderKey,
  httpSourceProviderKey,
  httpWindowPreferenceKey,
  poolWindowPreferenceKey,
} from "../features/usage/usageLimitsPreferences";
import { buildSubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const deepLink = "halo-dev://settings/usage?tab=limits";

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("subscription widget preferences sync", () => {
  it("orders providers including Antigravity according to usageLimitsProviderOrder", () => {
    const presentations = new Map([
      [
        EnvironmentId.make("env"),
        {
          entry: { target: { label: "Remote" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt,
                  windows: [
                    { id: "primary", kind: "session", label: "5-hour", usedPercent: 30 },
                    { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 20 },
                  ],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("claude"),
                driver: ProviderDriverKind.make("claudeAgent"),
                usageLimits: {
                  checkedAt,
                  windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 45 }],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: ProviderDriverKind.make("antigravity"),
                usageLimits: {
                  checkedAt,
                  windows: [
                    { id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 10 },
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 25,
                    },
                    {
                      id: "3p-weekly",
                      kind: "weekly",
                      label: "Claude & GPT · Weekly",
                      usedPercent: 60,
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    ]);

    const snapshot = buildSubscriptionUsageSnapshot(presentations, deepLink, 6, undefined, {
      usageLimitsProviderOrder: [
        driverProviderKey(ProviderDriverKind.make("antigravity")),
        driverProviderKey(ProviderDriverKind.make("claudeAgent")),
        driverProviderKey(ProviderDriverKind.make("codex")),
      ],
    });

    expect(snapshot.providers.map((p) => p.name)).toEqual(["Antigravity", "Claude", "Codex"]);
    expect(snapshot.providers[0]?.colors).toEqual({ light: "#23784a", dark: "#67c790" });
  });

  it("filters hidden windows before computing totalWindows and omits all-hidden providers", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const presentations = new Map([
      [
        EnvironmentId.make("env"),
        {
          entry: { target: { label: "Remote" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("codex"),
                driver: codexDriver,
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "primary",
                      kind: "session",
                      label: "5-hour",
                      usedPercent: 80,
                      resetsAt: "2026-09-05T12:02:00.000Z",
                    },
                    {
                      id: "secondary",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 25,
                      resetsAt: "2026-09-05T12:12:00.000Z",
                    },
                  ],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("claude"),
                driver: claudeDriver,
                usageLimits: {
                  checkedAt,
                  windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 50 }],
                },
              }),
            ],
          },
        },
      ],
    ]);

    const snapshot = buildSubscriptionUsageSnapshot(presentations, deepLink, 6, undefined, {
      hiddenUsageLimitWindows: [
        poolWindowPreferenceKey(codexDriver, { id: "session", kind: "session" }),
        poolWindowPreferenceKey(claudeDriver, { id: "five_hour", kind: "session" }),
      ],
    });

    // Claude's only window was hidden -> Claude is omitted completely.
    expect(snapshot.providers.map((p) => p.name)).toEqual(["Codex"]);
    // Codex's 5-hour window (resetting at 12:02) was hidden -> only Weekly remains, expiresAt uses 12:12.
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      totalWindows: 1,
      expiresAt: Date.parse("2026-09-05T12:12:00.000Z"),
      windows: [{ kind: "weekly", label: "Weekly", remaining: 75 }],
    });
  });

  it("includes HTTP quota sources in order, filters hidden windows, and redacts emails from ids and labels", () => {
    const presentations = new Map([
      [
        EnvironmentId.make("env"),
        {
          entry: { target: { label: "Remote" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("owner@corp.example"),
                kind: "http" as const,
                label: "Antigravity (owner@corp.example)",
                checkedAt,
                accounts: [],
                quotaAccounts: [
                  {
                    id: "secret-id@example.com",
                    label: "secret-label@example.com",
                    windows: [
                      {
                        id: "gemini-5h",
                        kind: "session" as const,
                        label: "Gemini 5h",
                        usedPercent: 15,
                      },
                      {
                        id: "gemini-weekly",
                        kind: "weekly" as const,
                        label: "Gemini Weekly (window@example.com)",
                        usedPercent: 40,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);

    const snapshot = buildSubscriptionUsageSnapshot(presentations, deepLink, 6, undefined, {
      usageLimitsProviderOrder: [httpSourceProviderKey("owner@corp.example")],
      hiddenUsageLimitWindows: [
        httpWindowPreferenceKey("owner@corp.example", "secret-id@example.com", {
          id: "gemini-5h",
          kind: "session",
        }),
      ],
    });

    expect(snapshot.providers).toHaveLength(1);
    expect(snapshot.providers[0]).toMatchObject({
      totalWindows: 1,
      windows: [{ kind: "weekly", remaining: 60 }],
    });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("secret-id@example.com");
    expect(serialized).not.toContain("secret-label@example.com");
    expect(serialized).not.toContain("owner@corp.example");
    expect(serialized).not.toContain("window@example.com");
    expect(serialized).not.toContain("@");
    // Ensure no explicit undefined values exist anywhere in the snapshot object (Android Kotlin bridge).
    const hasExplicitUndefined = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.some(hasExplicitUndefined);
      if (value && typeof value === "object") {
        return Object.values(value).some((v) => v === undefined || hasExplicitUndefined(v));
      }
      return false;
    };
    expect(hasExplicitUndefined(snapshot)).toBe(false);
  });
});
