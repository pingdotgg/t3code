import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  applyServerProviderCheckStamps,
  applyUsageLimitSourceCheckStamps,
  serverProviderCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";
import { buildSubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "t3code-dev://settings/usage?tab=limits";
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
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
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(providers: readonly ServerProvider[] = [provider()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { providers } },
    ],
  ]);
}

describe("subscription widget snapshots", () => {
  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([provider({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        providers: [
          provider({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.providers[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(20);
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      isCustom: false,
      capabilities: null,
    }));
    const initialProvider = provider({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: ProviderDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      providers: ReadonlyArray<ServerProvider>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialProvider], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.providers.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const providerStamps = serverProviderCheckStamps(
      [initialProvider],
      [
        {
          ...initialProvider,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedProviders = applyServerProviderCheckStamps([initialProvider], providerStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedProviders[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedProviders, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.providers.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });
  it("includes Antigravity and other limit-reporting providers without adding non-limit drivers", () => {
    const antigravity = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
            resetsAt: "2026-09-05T17:00:00.000Z",
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: 18,
            resetsAt: "2026-09-05T16:39:00.000Z",
          },
        ],
      },
    });
    const kiroWithoutLimits = provider({
      instanceId: ProviderInstanceId.make("kiro"),
      driver: ProviderDriverKind.make("kiro"),
      usageLimits: undefined,
    });
    const unsupportedCursor = provider({
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
    });

    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([antigravity, kiroWithoutLimits, unsupportedCursor]),
      deepLink,
      Infinity,
    );

    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers.map((entry) => entry.name)).toEqual(["Antigravity"]);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Antigravity",
      colors: { light: "#8c7bd1", dark: "#8c7bd1" },
      totalWindows: 2,
      windows: [
        { label: "Gemini Models · 5-hour", remaining: 82 },
        { label: "Claude and GPT models · 5-hour", remaining: 100 },
      ],
    });
  });
  it("deduplicates Cursor total window when auto and api windows are present", () => {
    const cursor = provider({
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
      usageLimits: {
        checkedAt,
        windows: [
          { id: "totalPercentUsed", kind: "monthly", label: "Total", usedPercent: 50 },
          { id: "autoPercentUsed", kind: "monthly", label: "Auto", usedPercent: 20 },
          { id: "apiPercentUsed", kind: "monthly", label: "API", usedPercent: 80 },
        ],
      },
    });

    const snapshot = buildSubscriptionUsageSnapshot(presentations([cursor]), deepLink, Infinity);
    expect(snapshot.providers).toHaveLength(1);
    expect(snapshot.providers[0]?.windows.map((entry) => entry.label)).toEqual(["API", "Auto"]);
  });
  it("retains Cursor Total window when a pooled account only reports Total", () => {
    const splitCursor = provider({
      instanceId: ProviderInstanceId.make("cursor-split"),
      driver: ProviderDriverKind.make("cursor"),
      auth: { status: "authenticated", email: "split@example.com" },
      usageLimits: {
        checkedAt,
        windows: [
          { id: "totalPercentUsed", kind: "monthly", label: "Total", usedPercent: 50 },
          { id: "autoPercentUsed", kind: "monthly", label: "Auto", usedPercent: 20 },
          { id: "apiPercentUsed", kind: "monthly", label: "API", usedPercent: 80 },
        ],
      },
    });
    const totalOnlyCursor = provider({
      instanceId: ProviderInstanceId.make("cursor-total"),
      driver: ProviderDriverKind.make("cursor"),
      auth: { status: "authenticated", email: "total@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ id: "totalPercentUsed", kind: "monthly", label: "Total", usedPercent: 30 }],
      },
    });

    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([splitCursor, totalOnlyCursor]),
      deepLink,
      Infinity,
    );
    expect(snapshot.providers).toHaveLength(1);
    expect(snapshot.providers[0]?.windows.map((entry) => entry.label)).toEqual([
      "API",
      "Total",
      "Auto",
    ]);
  });
});
