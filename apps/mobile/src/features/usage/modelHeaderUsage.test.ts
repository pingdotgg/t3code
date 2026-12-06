import { describe, expect, it } from "vite-plus/test";
import type { ModelSelection, ServerProvider, ServerProviderUsageWindow } from "@t3tools/contracts";

import { selectModelHeaderUsageWindow } from "./modelHeaderUsage";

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
            fetchedAt: "2026-06-01T11:55:00.000Z",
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
  it("prefers the 5-hour session window over the weekly window", () => {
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
      percent: 21,
      windowLabel: "5-hour",
    });
  });

  it("falls back to weekly when no 5-hour session window exists", () => {
    const provider = makeProvider({
      windows: [
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 48.6, resetsAt: FUTURE },
      ],
    });

    expect(selectModelHeaderUsageWindow([provider], claudeSelection, NOW)).toEqual({
      percent: 49,
      windowLabel: "Weekly",
    });
  });

  it("returns null when only monthly or other windows exist", () => {
    const provider = makeProvider({
      windows: [
        { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35, resetsAt: FUTURE },
      ],
    });

    expect(selectModelHeaderUsageWindow([provider], claudeSelection, NOW)).toBeNull();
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
      percent: 72,
      windowLabel: "Sonnet weekly",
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
      percent: 92,
      windowLabel: "Weekly",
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

  it("ignores non-matching providers and missing usage limits", () => {
    const codex = makeProvider({
      instanceId: "codex" as ServerProvider["instanceId"],
      driver: "codex" as ServerProvider["driver"],
      windows: [{ id: "primary", kind: "session", label: "5-hour", usedPercent: 40 }],
    });

    expect(selectModelHeaderUsageWindow([codex], claudeSelection, NOW)).toBeNull();
    expect(selectModelHeaderUsageWindow([makeProvider({})], claudeSelection, NOW)).toBeNull();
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
      percent: 33,
      windowLabel: "Weekly",
    });
  });
});
