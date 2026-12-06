import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
} from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  collectUsageLimitSections,
  describeSectionWindows,
  driverProviderKey,
  fiveHourVisibilitySummary,
  httpSourceProviderKey,
  httpWindowPreferenceKey,
  isRawProviderWindowHidden,
  moveProviderKeyOrder,
  orderUsageLimitSections,
  poolWindowPreferenceKey,
  sanitizeUsageLimitsPreferences,
  setFiveHourWindowsHidden,
  setWindowKeyHidden,
  visibleHttpQuotaAccounts,
  visiblePoolWindows,
} from "./usageLimitsPreferences";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "user@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makePresentations() {
  return new Map([
    [
      EnvironmentId.make("env"),
      {
        entry: { target: { label: "Studio" } },
        serverConfig: {
          providers: [
            makeProvider({
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: "primary",
                    kind: "session",
                    label: "5-hour",
                    usedPercent: 25,
                    windowDurationMins: 300,
                  },
                  { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 40 },
                ],
              },
            }),
            makeProvider({
              instanceId: ProviderInstanceId.make("antigravity"),
              driver: ProviderDriverKind.make("antigravity"),
              usageLimits: {
                checkedAt,
                windows: [
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini · 5-hour",
                    usedPercent: 10,
                    windowDurationMins: 300,
                  },
                  {
                    id: "gemini-weekly",
                    kind: "weekly",
                    label: "Gemini · Weekly",
                    usedPercent: 20,
                  },
                  {
                    id: "3p-5h",
                    kind: "session",
                    label: "Claude & GPT (shared) · 5-hour",
                    usedPercent: 50,
                    windowDurationMins: 300,
                  },
                  {
                    id: "3p-weekly",
                    kind: "weekly",
                    label: "Claude & GPT (shared) · Weekly",
                    usedPercent: 60,
                  },
                ],
              },
            }),
          ],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("ag-http"),
              kind: "http" as const,
              label: "Antigravity HTTP",
              checkedAt,
              accounts: [],
              quotaAccounts: [
                {
                  id: "acct-1",
                  label: "Primary",
                  windows: [
                    { id: "http-5h", kind: "session" as const, label: "5-hour", usedPercent: 15 },
                    {
                      id: "http-weekly",
                      kind: "weekly" as const,
                      label: "Weekly",
                      usedPercent: 30,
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
}

describe("usageLimitsPreferences", () => {
  it("sanitizes provider order and hidden window lists", () => {
    expect(
      sanitizeUsageLimitsPreferences({
        usageLimitsProviderOrder: [
          "driver:antigravity",
          "",
          "driver:antigravity",
          "  ",
          "driver:codex",
        ],
        hiddenUsageLimitWindows: ["driver:codex::session:session", "driver:codex::session:session"],
      }),
    ).toEqual({
      usageLimitsProviderOrder: ["driver:antigravity", "driver:codex"],
      hiddenUsageLimitWindows: ["driver:codex::session:session"],
    });
  });

  it("orders unified sections by saved provider order and appends unknown providers stably", () => {
    const presentations = makePresentations();
    const pools = collectLimitPools(collectLimitAccounts(presentations), now);
    const sources = collectHttpQuotaSources(presentations);
    const sections = collectUsageLimitSections(pools, sources);

    const ordered = orderUsageLimitSections(sections, [
      driverProviderKey(ProviderDriverKind.make("antigravity")),
      driverProviderKey(ProviderDriverKind.make("codex")),
    ]);

    expect(ordered.map((section) => section.providerKey)).toEqual([
      "driver:antigravity",
      "driver:codex",
      "http:ag-http",
    ]);
  });

  it("preserves unrelated provider positions when reordering a filtered subset", () => {
    const next = moveProviderKeyOrder(
      ["driver:b", "driver:d"],
      ["driver:a", "driver:b", "driver:c", "driver:d"],
      1,
      0,
    );
    expect(next).toEqual(["driver:a", "driver:d", "driver:c", "driver:b"]);
  });

  it("toggles all 5-hour limits across native pools and HTTP quota sources", () => {
    const presentations = makePresentations();
    const pools = collectLimitPools(collectLimitAccounts(presentations), now);
    const sources = collectHttpQuotaSources(presentations);
    const sections = collectUsageLimitSections(pools, sources);

    const hiddenAfterOff = setFiveHourWindowsHidden([], sections, true);
    const hiddenSet = new Set(hiddenAfterOff);
    expect(fiveHourVisibilitySummary(hiddenSet, sections)).toEqual({
      hasFiveHour: true,
      anyVisible: false,
    });

    // Weekly windows stay visible while 5-hour windows are hidden.
    const agSection = sections.find((s) => s.providerKey === "driver:antigravity");
    expect(agSection?.kind).toBe("pool");
    if (agSection?.kind === "pool") {
      expect(
        visiblePoolWindows(agSection.driver, agSection.windows, hiddenSet).map((w) => w.id),
      ).toEqual(["gemini-weekly", "3p-weekly"]);
    }

    const httpSection = sections.find((s) => s.providerKey === httpSourceProviderKey("ag-http"));
    expect(httpSection?.kind).toBe("http");
    if (httpSection?.kind === "http") {
      expect(
        visibleHttpQuotaAccounts(httpSection.source, hiddenSet)[0]?.windows.map((w) => w.id),
      ).toEqual(["http-weekly"]);
    }

    // Turning back on restores all 5-hour windows.
    const hiddenAfterOn = setFiveHourWindowsHidden(hiddenAfterOff, sections, false);
    expect(fiveHourVisibilitySummary(new Set(hiddenAfterOn), sections)).toEqual({
      hasFiveHour: true,
      anyVisible: true,
    });
  });

  it("supports hiding individual Antigravity Claude/GPT windows without hiding Gemini", () => {
    const presentations = makePresentations();
    const pools = collectLimitPools(collectLimitAccounts(presentations), now);
    const sections = collectUsageLimitSections(pools, []);
    const agSection = sections.find((s) => s.providerKey === "driver:antigravity")!;
    const windows = describeSectionWindows(agSection);
    const hidden3p = windows
      .filter((w) => w.key.includes("::session:3p-") || w.key.includes("::weekly:3p-"))
      .reduce<readonly string[]>((acc, w) => setWindowKeyHidden(acc, w.key, true), []);

    if (agSection.kind === "pool") {
      expect(
        visiblePoolWindows(agSection.driver, agSection.windows, new Set(hidden3p)).map((w) => w.id),
      ).toEqual(["gemini-5h", "gemini-weekly"]);
    }
  });

  it("matches pooled Codex hidden keys against raw primary/secondary provider windows", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const hidden = new Set([
      poolWindowPreferenceKey(codexDriver, { id: "session", kind: "session" }),
    ]);
    expect(isRawProviderWindowHidden(codexDriver, { id: "primary", kind: "session" }, hidden)).toBe(
      true,
    );
    expect(
      isRawProviderWindowHidden(codexDriver, { id: "secondary", kind: "weekly" }, hidden),
    ).toBe(false);
    expect(httpWindowPreferenceKey("ag-http", "acct-1", { id: "http-5h", kind: "session" })).toBe(
      "http:ag-http::acct-1:session:http-5h",
    );
  });
});
