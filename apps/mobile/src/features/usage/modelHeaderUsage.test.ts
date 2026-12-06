import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  type ModelSelection,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import { needsModelHeaderUsageRefresh, selectModelHeaderUsageWindow } from "./modelHeaderUsage";
import { httpWindowPreferenceKey, poolWindowPreferenceKey } from "./usageLimitsPreferences";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const FUTURE = "2026-06-01T15:00:00.000Z";
const PAST = "2026-06-01T11:00:00.000Z";

function makeProvider(
  overrides: Partial<ServerProvider> & {
    readonly windows?: readonly ServerProviderUsageWindow[];
  },
): ServerProvider {
  const { windows, ...rest } = overrides;
  return {
    instanceId: "claudeAgent" as ServerProvider["instanceId"],
    driver: "claudeAgent",
    label: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-01T11:55:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...(windows
      ? {
          usageLimits: {
            checkedAt: "2026-06-01T11:55:00.000Z",
            windows: [...windows],
          },
        }
      : {}),
    ...rest,
  } as unknown as ServerProvider;
}

const claudeSelection = {
  instanceId: "claudeAgent",
  model: "claude-sonnet-4-6",
} as ModelSelection;

describe("selectModelHeaderUsageWindow", () => {
  it("prefers the 5-hour session window over the weekly window and returns remaining percent", () => {
    const provider = makeProvider({
      windows: [
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 64, resetsAt: FUTURE },
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          usedPercent: 21.4,
          windowDurationMins: 300,
          resetsAt: FUTURE,
        },
      ],
    });

    expect(selectModelHeaderUsageWindow([provider], claudeSelection, NOW)).toEqual({
      percent: 79,
      windowLabel: "5-hour",
      driver: "claudeAgent",
    });
  });

  it("falls back to weekly when no 5-hour session window exists", () => {
    const provider = makeProvider({
      windows: [
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 48.6, resetsAt: FUTURE },
      ],
    });

    expect(selectModelHeaderUsageWindow([provider], claudeSelection, NOW)).toEqual({
      percent: 51,
      windowLabel: "Weekly",
      driver: "claudeAgent",
    });
  });

  it("falls back to monthly or other windows when no 5-hour or weekly window exists", () => {
    const provider = makeProvider({
      windows: [
        { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35, resetsAt: FUTURE },
      ],
    });

    expect(selectModelHeaderUsageWindow([provider], claudeSelection, NOW)).toEqual({
      percent: 65,
      windowLabel: "Monthly",
      driver: "claudeAgent",
    });
  });

  it("prefers a model-specific window over a generic window of the same tier", () => {
    const provider = makeProvider({
      windows: [
        { id: "weekly", kind: "weekly", label: "All models", usedPercent: 20, resetsAt: FUTURE },
        {
          id: "sonnet-weekly",
          kind: "weekly",
          label: "Sonnet weekly",
          modelIds: ["claude-sonnet-4-6"],
          usedPercent: 72,
          resetsAt: FUTURE,
        },
        {
          id: "opus-weekly",
          kind: "weekly",
          label: "Opus weekly",
          modelIds: ["claude-opus-4-6"],
          usedPercent: 95,
          resetsAt: FUTURE,
        },
      ],
    });

    expect(selectModelHeaderUsageWindow([provider], claudeSelection, NOW)).toEqual({
      percent: 28,
      windowLabel: "Sonnet weekly",
      driver: "claudeAgent",
    });
  });

  it("skips an expired session reading, falls back to current weekly, and returns null when none are current", () => {
    const withCurrentWeekly = makeProvider({
      windows: [
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          usedPercent: 100,
          windowDurationMins: 300,
          resetsAt: PAST,
        },
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 92, resetsAt: FUTURE },
      ],
    });
    expect(selectModelHeaderUsageWindow([withCurrentWeekly], claudeSelection, NOW)).toEqual({
      percent: 8,
      windowLabel: "Weekly",
      driver: "claudeAgent",
    });

    const expiredOnly = makeProvider({
      windows: [
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          usedPercent: 85,
          windowDurationMins: 300,
          resetsAt: PAST,
        },
      ],
    });
    expect(selectModelHeaderUsageWindow([expiredOnly], claudeSelection, NOW)).toBeNull();
  });

  it("matches Antigravity Gemini/Neon and 3p Claude/GPT buckets separately", () => {
    const antigravity = makeProvider({
      instanceId: "antigravity" as ServerProvider["instanceId"],
      driver: "antigravity" as ServerProvider["driver"],
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: 12,
          windowDurationMins: 300,
          resetsAt: FUTURE,
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude & GPT (shared) · 5-hour",
          usedPercent: 78,
          windowDurationMins: 300,
          resetsAt: FUTURE,
        },
      ],
    });

    expect(
      selectModelHeaderUsageWindow(
        [antigravity],
        { instanceId: "antigravity", model: "gemini-4-neon" } as ModelSelection,
        NOW,
      ),
    ).toEqual({
      percent: 88,
      windowLabel: "Gemini · 5-hour",
      driver: "antigravity",
    });

    expect(
      selectModelHeaderUsageWindow(
        [antigravity],
        { instanceId: "antigravity", model: "claude-sonnet-4-6" } as ModelSelection,
        NOW,
      ),
    ).toEqual({
      percent: 22,
      windowLabel: "Claude & GPT (shared) · 5-hour",
      driver: "antigravity",
    });
  });

  it("falls back to Antigravity HTTP quota sources when provider.usageLimits is absent", () => {
    const antigravity = makeProvider({
      instanceId: "antigravity" as ServerProvider["instanceId"],
      driver: "antigravity" as ServerProvider["driver"],
    });
    const usageLimitSources = [
      {
        id: "ag-http",
        kind: "http",
        label: "Antigravity Quota",
        checkedAt: "2026-06-01T11:55:00.000Z",
        accounts: [],
        quotaAccounts: [
          {
            id: "acct-1",
            label: "Primary",
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini 5-hour",
                usedPercent: 25,
                resetsAt: FUTURE,
              },
              {
                id: "gemini-weekly",
                kind: "weekly",
                label: "Gemini Weekly",
                usedPercent: 40,
                resetsAt: FUTURE,
              },
            ],
          },
        ],
      },
    ] as unknown as UsageLimitSourceSnapshots;

    expect(
      selectModelHeaderUsageWindow(
        [antigravity],
        { instanceId: "antigravity", model: "4-neon" } as ModelSelection,
        NOW,
        { usageLimitSources },
      ),
    ).toEqual({
      percent: 75,
      windowLabel: "Gemini 5-hour",
      driver: "antigravity",
    });

    // Respects hidden HTTP window preferences and falls back to weekly.
    const hiddenWindows = new Set([
      httpWindowPreferenceKey("ag-http", "acct-1", { id: "gemini-5h", kind: "session" }),
    ]);
    expect(
      selectModelHeaderUsageWindow(
        [antigravity],
        { instanceId: "antigravity", model: "4-neon" } as ModelSelection,
        NOW,
        { usageLimitSources, hiddenWindows },
      ),
    ).toEqual({
      percent: 60,
      windowLabel: "Gemini Weekly",
      driver: "antigravity",
    });
  });

  it("respects hidden 5-hour limits for Codex pooled keys and falls back to weekly", () => {
    const codex = makeProvider({
      instanceId: "codex" as ServerProvider["instanceId"],
      driver: "codex" as ServerProvider["driver"],
      windows: [
        { id: "primary", kind: "session", label: "5-hour", usedPercent: 45, resetsAt: FUTURE },
        { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 30, resetsAt: FUTURE },
      ],
    });
    const hiddenWindows = new Set([
      poolWindowPreferenceKey(ProviderDriverKind.make("codex"), {
        id: "session",
        kind: "session",
      }),
    ]);

    expect(
      selectModelHeaderUsageWindow(
        [codex],
        { instanceId: "codex", model: "gpt-5.4" } as ModelSelection,
        NOW,
        { hiddenWindows },
      ),
    ).toEqual({
      percent: 70,
      windowLabel: "Weekly",
      driver: "codex",
    });
  });

  it("excludes Codex individual credit cap when plan windows exist", () => {
    const codex = makeProvider({
      instanceId: "codex" as ServerProvider["instanceId"],
      driver: "codex" as ServerProvider["driver"],
      windows: [
        { id: "individual", kind: "session", label: "Credits", usedPercent: 90 },
        { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 33 },
      ],
    });

    expect(
      selectModelHeaderUsageWindow(
        [codex],
        { instanceId: "codex", model: "gpt-5.4" } as ModelSelection,
        NOW,
      ),
    ).toEqual({
      percent: 67,
      windowLabel: "Weekly",
      driver: "codex",
    });
  });

  it("ignores hub accounts on another endpoint and honors explicit HTTP providerInstanceId bindings", () => {
    const codex = makeProvider({
      instanceId: "codex-work" as ServerProvider["instanceId"],
      driver: ProviderDriverKind.make("codex"),
      auth: { status: "authenticated", endpoint: "https://hub-a.example.com" },
    });
    const usageLimitSources = [
      {
        id: "hub-b",
        kind: "cliproxy",
        label: "Other Hub",
        origin: "https://hub-b.example.com",
        checkedAt: "2026-06-01T11:55:00.000Z",
        accounts: [
          {
            id: "other-acct",
            driver: "codex",
            usageLimits: {
              checkedAt: "2026-06-01T11:55:00.000Z",
              windows: [
                {
                  id: "primary",
                  kind: "session",
                  label: "5-hour",
                  usedPercent: 90,
                  resetsAt: FUTURE,
                },
              ],
            },
          },
        ],
      },
      {
        id: "http-custom",
        kind: "http",
        label: "Custom Quota",
        checkedAt: "2026-06-01T11:55:00.000Z",
        accounts: [],
        quotaAccounts: [
          {
            id: "wrong-instance",
            label: "Other",
            providerInstanceId: "codex-personal",
            windows: [
              {
                id: "session",
                kind: "session",
                label: "5-hour",
                usedPercent: 80,
                resetsAt: FUTURE,
              },
            ],
          },
          {
            id: "right-instance",
            label: "Work",
            providerInstanceId: "codex-work",
            windows: [
              {
                id: "session",
                kind: "session",
                label: "5-hour",
                usedPercent: 18,
                resetsAt: FUTURE,
              },
            ],
          },
        ],
      },
    ] as unknown as UsageLimitSourceSnapshots;

    expect(
      selectModelHeaderUsageWindow(
        [codex],
        { instanceId: "codex-work", model: "gpt-5.4" } as ModelSelection,
        NOW,
        { usageLimitSources },
      ),
    ).toEqual({
      percent: 82,
      windowLabel: "5-hour",
      driver: "codex",
    });

    // An Antigravity HTTP account bound to another instance is never stolen by an unbound instance.
    const antigravity = makeProvider({
      instanceId: "ag-other" as ServerProvider["instanceId"],
      driver: ProviderDriverKind.make("antigravity"),
    });
    const boundOnlySources = [
      {
        id: "ag-http",
        kind: "http",
        label: "Antigravity Quota",
        checkedAt: "2026-06-01T11:55:00.000Z",
        accounts: [],
        quotaAccounts: [
          {
            id: "acct-primary",
            label: "Primary",
            providerInstanceId: "ag-primary",
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini 5h",
                usedPercent: 25,
                resetsAt: FUTURE,
              },
            ],
          },
        ],
      },
    ] as unknown as UsageLimitSourceSnapshots;
    expect(
      selectModelHeaderUsageWindow(
        [antigravity],
        { instanceId: "ag-other", model: "gemini-4-neon" } as ModelSelection,
        NOW,
        { usageLimitSources: boundOnlySources },
      ),
    ).toBeNull();
  });

  it("suppresses Cursor aggregate totalPercentUsed when Auto and API windows exist", () => {
    const cursorDriver = ProviderDriverKind.make("cursor");
    const cursor = makeProvider({
      instanceId: "cursor" as ServerProvider["instanceId"],
      driver: cursorDriver,
      windows: [
        {
          id: "totalPercentUsed",
          kind: "monthly",
          label: "Total",
          usedPercent: 50,
          resetsAt: FUTURE,
        },
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Auto",
          usedPercent: 20,
          resetsAt: FUTURE,
        },
        { id: "apiPercentUsed", kind: "monthly", label: "API", usedPercent: 40, resetsAt: FUTURE },
      ],
    });
    const hiddenWindows = new Set([
      poolWindowPreferenceKey(cursorDriver, { id: "autoPercentUsed", kind: "monthly" }),
      poolWindowPreferenceKey(cursorDriver, { id: "apiPercentUsed", kind: "monthly" }),
    ]);

    expect(
      selectModelHeaderUsageWindow(
        [cursor],
        { instanceId: "cursor", model: "auto" } as ModelSelection,
        NOW,
        { hiddenWindows },
      ),
    ).toBeNull();
  });

  it("treats stale or probe-failed readings as outdated and refreshes when the preferred session window expires", () => {
    const stale = makeProvider({
      usageLimits: {
        checkedAt: "2026-06-01T11:00:00.000Z",
        windows: [
          { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 30, resetsAt: FUTURE },
        ],
      },
    });
    expect(selectModelHeaderUsageWindow([stale], claudeSelection, NOW)).toBeNull();
    expect(needsModelHeaderUsageRefresh([stale], claudeSelection, NOW)).toBe(true);

    // Expired 5-hour session window with a still-fresh weekly fallback should show weekly AND request a refresh.
    const expiredSessionWithWeekly = makeProvider({
      windows: [
        {
          id: "session",
          kind: "session",
          label: "5-hour",
          usedPercent: 80,
          windowDurationMins: 300,
          resetsAt: PAST,
        },
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 30, resetsAt: FUTURE },
      ],
    });
    expect(selectModelHeaderUsageWindow([expiredSessionWithWeekly], claudeSelection, NOW)).toEqual({
      percent: 70,
      windowLabel: "Weekly",
      driver: "claudeAgent",
    });
    expect(needsModelHeaderUsageRefresh([expiredSessionWithWeekly], claudeSelection, NOW)).toBe(
      true,
    );
  });

  it("detects when a thread header needs a background limits refresh", () => {
    const missingLimits = makeProvider({});
    expect(needsModelHeaderUsageRefresh([missingLimits], claudeSelection, NOW)).toBe(true);

    const hiddenOnly = makeProvider({
      windows: [
        { id: "session", kind: "session", label: "5-hour", usedPercent: 20, resetsAt: FUTURE },
      ],
    });
    const hiddenWindows = new Set([
      poolWindowPreferenceKey(ProviderDriverKind.make("claudeAgent"), {
        id: "session",
        kind: "session",
      }),
    ]);
    expect(
      needsModelHeaderUsageRefresh([hiddenOnly], claudeSelection, NOW, { hiddenWindows }),
    ).toBe(false);
  });
});
