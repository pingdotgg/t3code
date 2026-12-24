import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_USAGE_PAGE_PREFERENCES,
  decodeUsagePagePreferences,
  decodeUsagePagePreferencesJson,
  normalizeUsagePagePreferences,
  resolveUsageEnvironmentSelection,
  selectedUsageEnvironmentSet,
  serializeUsageEnvironmentSelection,
  toggleUsageEnvironment,
} from "./usagePreferences.ts";

const a = EnvironmentId.make("a");
const b = EnvironmentId.make("b");
const c = EnvironmentId.make("c");
const removed = EnvironmentId.make("removed");
const environments = [a, b, c].map((environmentId) => ({ environmentId }));

describe("usage page preferences", () => {
  it("decodes legacy v1 JSON without selectedEnvironmentIds or breakdown", () => {
    expect(
      decodeUsagePagePreferencesJson(
        JSON.stringify({ metric: "cost", windowDays: 7, hiddenProviders: ["codex"] }),
      ),
    ).toEqual({
      metric: "cost",
      windowDays: 7,
      hiddenProviders: ["codex"],
    });
  });

  it("preserves explicit empty environment selection distinct from null or omitted", () => {
    expect(
      decodeUsagePagePreferences({
        metric: "tokens",
        windowDays: 1,
        selectedEnvironmentIds: [],
      }),
    ).toEqual({
      metric: "tokens",
      windowDays: 1,
      selectedEnvironmentIds: [],
    });

    expect(
      normalizeUsagePagePreferences({
        metric: "tokens",
        windowDays: 1,
        selectedEnvironmentIds: null,
        breakdown: "model",
        hiddenProviders: [],
      }),
    ).toEqual({
      metric: "tokens",
      windowDays: 1,
    });
  });

  it("deduplicates selectedEnvironmentIds and hiddenProviders", () => {
    expect(
      normalizeUsagePagePreferences({
        metric: "cost",
        windowDays: 90,
        hiddenProviders: ["codex", "claude", "codex"],
        selectedEnvironmentIds: [a, b, a],
        breakdown: "time",
      }),
    ).toEqual({
      metric: "cost",
      windowDays: 90,
      hiddenProviders: ["codex", "claude"],
      selectedEnvironmentIds: [a, b],
      breakdown: "time",
    });
  });

  it("decodes field-by-field so corrupt fields fall back without discarding valid ones", () => {
    expect(
      decodeUsagePagePreferences({
        metric: "cost",
        windowDays: 14,
        hiddenProviders: ["codex", "unknown-provider"],
        selectedEnvironmentIds: [42, "env-1", "   ", "env-1"],
        breakdown: "hourly",
      }),
    ).toEqual({
      metric: "cost",
      windowDays: 30,
      hiddenProviders: ["codex"],
      selectedEnvironmentIds: [EnvironmentId.make("env-1")],
    });

    expect(
      decodeUsagePagePreferences({
        metric: "tokens",
        windowDays: 7,
        selectedEnvironmentIds: [42, "   "],
        breakdown: "time",
      }),
    ).toEqual({
      metric: "tokens",
      windowDays: 7,
      breakdown: "time",
    });

    expect(decodeUsagePagePreferencesJson("{not json")).toEqual(DEFAULT_USAGE_PAGE_PREFERENCES);
  });

  it("round-trips environment selection between Set and array", () => {
    expect(selectedUsageEnvironmentSet(undefined)).toBeNull();
    expect(selectedUsageEnvironmentSet(null)).toBeNull();
    expect(selectedUsageEnvironmentSet([])).toEqual(new Set());
    expect(selectedUsageEnvironmentSet([a, b])).toEqual(new Set([a, b]));
    expect(serializeUsageEnvironmentSelection(null)).toBeNull();
    expect(serializeUsageEnvironmentSelection(new Set())).toEqual([]);
    expect(serializeUsageEnvironmentSelection(new Set([a, b]))).toEqual([a, b]);
  });

  it("normalizes and decodes usageAccessDefaults field-by-field", () => {
    const codex = ProviderDriverKind.make("codex");
    const claude = ProviderDriverKind.make("claudeAgent");
    expect(
      normalizeUsagePagePreferences({
        metric: "cost",
        windowDays: 30,
        usageAccessDefaults: {},
      }),
    ).toEqual({
      metric: "cost",
      windowDays: 30,
    });
    expect(
      decodeUsagePagePreferences({
        metric: "tokens",
        windowDays: 7,
        usageAccessDefaults: {
          codex: "allowed",
          claudeAgent: "denied",
          "bad key!": "allowed",
          pi: "maybe",
        },
      }),
    ).toEqual({
      metric: "tokens",
      windowDays: 7,
      usageAccessDefaults: {
        [codex]: "allowed",
        [claude]: "denied",
      },
    });
    expect(
      decodeUsagePagePreferences({
        metric: "cost",
        windowDays: 30,
        usageAccessDefaults: ["codex"],
      }),
    ).toEqual({
      metric: "cost",
      windowDays: 30,
    });
  });
});

describe("usage environment selection", () => {
  it("falls back to all mode when every selected environment is gone and catalog is ready", () => {
    expect(resolveUsageEnvironmentSelection(null, environments, true)).toBeNull();
    expect(resolveUsageEnvironmentSelection([], environments, true)).toEqual(new Set());
    expect(resolveUsageEnvironmentSelection([a, removed], environments, true)).toEqual(
      new Set([a, removed]),
    );
    expect(resolveUsageEnvironmentSelection([removed], environments, true)).toBeNull();
    expect(resolveUsageEnvironmentSelection([removed], environments, false)).toEqual(
      new Set([removed]),
    );
  });

  it("can exclude an environment from all, then select all again", () => {
    const selected = toggleUsageEnvironment(null, environments, b);
    expect(selected).toEqual(new Set([a, c]));
    expect(toggleUsageEnvironment(selected, environments, b)).toBeNull();
  });

  it("does not count removed IDs toward selecting all current environments", () => {
    expect(toggleUsageEnvironment(new Set([a, removed]), environments, b)).toEqual(new Set([a, b]));
  });

  it("returns to all mode despite stale IDs when every current environment is selected", () => {
    expect(toggleUsageEnvironment(new Set([a, c, removed]), environments, b)).toBeNull();
  });

  it("includes newly connected environments only in all mode", () => {
    const expanded = [...environments, { environmentId: removed }];
    expect(toggleUsageEnvironment(null, expanded, a)).toEqual(new Set([b, c, removed]));
    expect(toggleUsageEnvironment(new Set([a, b, c]), expanded, a)).toEqual(new Set([b, c]));
  });

  it("keeps empty selection when toggling against an empty environment list", () => {
    expect(toggleUsageEnvironment(new Set(), [], a)).toEqual(new Set());
  });
});
