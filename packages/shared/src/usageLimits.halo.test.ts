import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceAccount,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { collectLimitAccounts, collectHttpQuotaSources } from "./usageLimits.ts";
import { collectLimitNotices } from "./usageLimitsCopy.ts";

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

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: "1.5.24",
    status: "ready",
    auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("HTTP quota notice suppression", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const signInNotice = "Sign in with Google to see Antigravity limits.";
  const antigravitySignInUnavailable = {
    checkedAt,
    windows: [],
    unavailable: { reason: "unsupported" as const, message: signInNotice },
  };
  const antigravityHttpSource = {
    id: UsageLimitSourceId.make("antigravity-http"),
    kind: "http" as const,
    label: "Antigravity",
    checkedAt,
    accounts: [],
    quotaAccounts: [
      {
        id: "gemini",
        label: "Gemini Models",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly" as const,
            label: "Weekly Limit",
            usedPercent: 25,
          },
        ],
      },
    ],
  };

  it("suppresses Antigravity sign-in notice when authenticated and covered by an unbound Antigravity HTTP source", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [makeProvider({ usageLimits: antigravitySignInUnavailable })],
            usageLimitSources: [antigravityHttpSource],
          },
        },
      ],
    ]);

    expect(collectLimitNotices(input)).toEqual([]);
  });

  it("suppresses a provider notice when an HTTP quota account is explicitly bound to that instance", () => {
    const codexId = ProviderInstanceId.make("codex-work");
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: codexId,
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex Work",
                usageLimits: {
                  checkedAt,
                  windows: [],
                  unavailable: { reason: "probeFailed", message: "Could not read limits." },
                },
              }),
            ],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("custom-http"),
                kind: "http" as const,
                label: "Custom Quota",
                checkedAt,
                accounts: [],
                quotaAccounts: [
                  {
                    id: "acct-1",
                    label: "Work",
                    providerInstanceId: codexId,
                    windows: [
                      {
                        id: "session",
                        kind: "session" as const,
                        label: "Session",
                        usedPercent: 10,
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

    expect(collectLimitNotices(input)).toEqual([]);
  });

  it("keeps the notice when Antigravity is unauthenticated and only an unbound HTTP source exists", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [
              makeProvider({
                auth: { status: "unauthenticated" },
                usageLimits: antigravitySignInUnavailable,
              }),
            ],
            usageLimitSources: [antigravityHttpSource],
          },
        },
      ],
    ]);

    expect(collectLimitNotices(input)).toEqual([`Antigravity: ${signInNotice}`]);
  });

  it("keeps the notice when the Antigravity HTTP source errored or returned no windows", () => {
    const errored = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [makeProvider({ usageLimits: antigravitySignInUnavailable })],
            usageLimitSources: [{ ...antigravityHttpSource, error: "Request timed out." }],
          },
        },
      ],
    ]);
    expect(collectLimitNotices(errored)).toEqual([
      `Antigravity: ${signInNotice}`,
      "Antigravity: Request timed out.",
    ]);

    const emptyWindows = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [makeProvider({ usageLimits: antigravitySignInUnavailable })],
            usageLimitSources: [
              {
                ...antigravityHttpSource,
                quotaAccounts: [{ id: "gemini", label: "Gemini Models", windows: [] }],
              },
            ],
          },
        },
      ],
    ]);
    expect(collectLimitNotices(emptyWindows)).toEqual([`Antigravity: ${signInNotice}`]);
  });

  it("scopes HTTP quota suppression to the same environment", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [makeProvider({ usageLimits: antigravitySignInUnavailable })],
            usageLimitSources: [antigravityHttpSource],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "VPS" } },
          serverConfig: {
            providers: [makeProvider({ usageLimits: antigravitySignInUnavailable })],
            usageLimitSources: [],
          },
        },
      ],
    ]);

    expect(collectLimitNotices(input)).toEqual([`VPS · Antigravity: ${signInNotice}`]);
  });

  it("preserves explicit usage access prompts even when an HTTP source exists", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [
              makeProvider({
                usageLimits: { checkedAt, windows: [], needsUsageAccess: true },
              }),
            ],
            usageLimitSources: [antigravityHttpSource],
          },
        },
      ],
    ]);

    expect(collectLimitNotices(input)).toEqual([
      "Antigravity: Allow usage access to show this agent's limits.",
    ]);
  });
});
