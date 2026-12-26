import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PLACEMENT_POLICY,
  PLACEMENT_INSTANCE_ID,
  type PlacementEntry,
  type PlacementProfile,
  type PlacementRule,
} from "@t3tools/contracts/placement";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  placementDisplaySelection,
  placementMoveTarget,
  placementReturnTarget,
  PLACEMENT_RETURN_IDLE_MS,
  placementAdmission,
  placementBankedReset,
  placementWaitTarget,
  placementCommandProvider,
  placementProfileOfTags,
  placementSelectionOutOfUsage,
  placementWaitsForReset,
  placementTag,
  rankPlacementProfile,
  resolvePlacementProfile,
  resolvePlacementProfileId,
  usableHours,
  withPlacementInstanceSetting,
  withPlacementProvider,
  type PlacementLoad,
} from "./placement.ts";

const now = Date.parse("2026-11-21T14:30:00.000Z");
const hours = (count: number) => DateTime.formatIso(DateTime.makeUnsafe(now + count * 3_600_000));

const claude = (model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model,
});
const david = claude("claude-david/claude-opus-5-5");
const one = claude("claude-1/claude-opus-5-5");
const alex = claude("claude-alex/claude-opus-5-5");

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-21T14:00:00.000Z",
  models: [david, one, alex].map((selection) => ({
    slug: selection.model,
    name: selection.model,
    isCustom: true,
    capabilities: null,
  })) as unknown as ServerProvider["models"],
  slashCommands: [],
  skills: [],
};

const windows = (
  session: number,
  weekly: number,
  weeklyResetHours = 72,
  sessionResetHours = 3,
): ServerProviderUsageWindow[] => [
  {
    id: "five_hour",
    kind: "session",
    label: "Session",
    usedPercent: session,
    resetsAt: hours(sessionResetHours),
  },
  {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    usedPercent: weekly,
    resetsAt: hours(weeklyResetHours),
  },
];

const account = (
  id: string,
  model: string,
  limits: ServerProviderUsageWindow[],
): UsageLimitSourceAccount => ({
  id,
  driver: ProviderDriverKind.make("claudeAgent"),
  models: [model],
  usageLimits: { checkedAt: "2026-11-21T14:29:00.000Z", windows: limits },
});

const hub = (accounts: UsageLimitSourceAccount[]): UsageLimitSourceSnapshot[] => [
  {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "hub",
    checkedAt: "2026-11-21T14:29:00.000Z",
    accounts,
  },
];

const profile = (entries: ReadonlyArray<PlacementEntry>) => ({ label: "Coding", entries });

const rank = (input: {
  entries: ReadonlyArray<PlacementEntry>;
  accounts: UsageLimitSourceAccount[];
  load?: (selection: ModelSelection) => PlacementLoad;
  policy?: Partial<typeof DEFAULT_PLACEMENT_POLICY>;
  rule?: PlacementRule;
}) =>
  rankPlacementProfile({
    id: "coding",
    profile: profile(input.entries),
    policy: { ...DEFAULT_PLACEMENT_POLICY, ...input.policy },
    providers: [provider],
    sources: hub(input.accounts),
    now,
    load: input.load ?? (() => ({ running: 0 })),
    ...(input.rule === undefined
      ? {}
      : {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [provider.instanceId]: { driver: provider.driver } },
            placementRules: { "claudeAgent/claude-david": input.rule },
          },
        }),
  });

describe("rankPlacementProfile", () => {
  it("keeps the profile order while every account has room", () => {
    const decision = rank({
      entries: [
        { selection: one, enabled: true },
        { selection: david, enabled: true },
      ],
      accounts: [
        account("claude-1.json", one.model, windows(10, 20)),
        account("claude-david.json", david.model, windows(5, 10)),
      ],
    });
    expect(decision.next).toEqual(one);
    expect(decision.ranked.map((entry) => entry.state)).toEqual(["ok", "ok"]);
  });

  it("reads each gateway account from the hub account that routes its model", () => {
    const decision = rank({
      entries: [
        { selection: david, enabled: true },
        { selection: one, enabled: true },
      ],
      accounts: [
        account("claude-david.json", david.model, windows(97, 50)),
        account("claude-1.json", one.model, windows(10, 20)),
      ],
    });
    expect(decision.next).toEqual(one);
    expect(decision.ranked[1]).toMatchObject({ selection: david, state: "over_threshold" });
    expect(decision.ranked[0]?.session?.usedPercent).toBe(10);
  });

  it("puts an account first once its weekly allowance needs nearly every window left", () => {
    // claude-david on 2026-11-21: weekly at 74%, resetting in 19.5 hours, 13.7% per session.
    const decision = rank({
      entries: [
        { selection: one, enabled: true, sessionShareOfWeekly: 13.2 },
        { selection: david, enabled: true, sessionShareOfWeekly: 13.7 },
      ],
      accounts: [
        account("claude-1.json", one.model, windows(0, 65, 34.5)),
        account("claude-david.json", david.model, windows(9, 74, 19.5)),
      ],
    });
    expect(decision.next).toEqual(david);
    expect(decision.ranked[0]).toMatchObject({ state: "promoted", weeklySlackSessions: 2 });
    expect(decision.ranked[1]).toMatchObject({ state: "ok", weeklySlackSessions: 4.2 });
  });

  it("uses up a weekly allowance about to expire without a configured share", () => {
    // agy-david's Opus weekly on 2026-12-10: unused, resetting in 2 hours, last in the order.
    const decision = rank({
      entries: [
        { selection: one, enabled: true },
        { selection: david, enabled: true },
      ],
      accounts: [
        account("claude-1.json", one.model, windows(10, 30, 96)),
        account("claude-david.json", david.model, windows(0, 20, 2, 2)),
      ],
    });
    expect(decision.next).toEqual(david);
    expect(decision.ranked[0]).toMatchObject({ state: "promoted" });
    expect(decision.ranked[1]).toMatchObject({ state: "ok" });
  });

  it("has no switch point for the weekly window", () => {
    const entries = [
      { selection: one, enabled: true, sessionShareOfWeekly: 13.2 },
      { selection: david, enabled: true, sessionShareOfWeekly: 13.7 },
    ];
    const at = (weekly: number, resetHours: number) =>
      rank({
        entries,
        accounts: [
          account("claude-1.json", one.model, windows(10, 20)),
          account("claude-david.json", david.model, windows(10, weekly, resetHours)),
        ],
      });
    expect(at(97, 1).next).toEqual(david);
    expect(at(97, 1).ranked[0]).toMatchObject({ selection: david, state: "promoted" });
    expect(at(97, 72).next).toEqual(one);
    expect(at(97, 72).ranked[1]).toMatchObject({ selection: david, state: "ok" });
    expect(at(100, 1).next).toEqual(one);
  });

  it("lets a session window within 30 minutes of its reset run into the limit", () => {
    const at = (sessionResetHours: number) =>
      rank({
        entries: [
          { selection: david, enabled: true },
          { selection: one, enabled: true },
        ],
        accounts: [
          account("claude-david.json", david.model, windows(97, 50, 72, sessionResetHours)),
          account("claude-1.json", one.model, windows(10, 20)),
        ],
      });
    expect(at(0.4).next).toEqual(one);
    expect(at(0.4).ranked[0]).toMatchObject({
      selection: david,
      state: "ok",
      acceptsNewWork: false,
    });
    expect(at(0.6).next).toEqual(one);
    expect(at(0.6).ranked[1]).toMatchObject({ selection: david, state: "over_threshold" });
  });

  it("moves a thread before a limit runs out at the current pace", () => {
    const stateOf = (
      session: number,
      weekly: number,
      sessionResetHours = 3,
      burnPerThreadPerHour: number | null = 30,
    ) =>
      rank({
        entries: [{ selection: david, enabled: true, sessionShareOfWeekly: 10 }],
        accounts: [
          account(
            "claude-david.json",
            david.model,
            windows(session, weekly, 72, sessionResetHours),
          ),
        ],
        load: () =>
          burnPerThreadPerHour === null ? { running: 2 } : { running: 2, burnPerThreadPerHour },
      }).ranked[0];
    // Two threads at 30% per hour: 20% left lasts 20 minutes, 8% only 8.
    expect(stateOf(80, 20)?.state).not.toBe("over_threshold");
    expect(stateOf(92, 20)).toMatchObject({
      state: "over_threshold",
      reason: expect.stringContaining("session limit is at 92%"),
    });
    // Near a session reset the thread runs into the limit and waits.
    expect(stateOf(92, 20, 0.4)?.state).not.toBe("over_threshold");
    // Weekly: 6% per hour leaves 0.8% for 8 minutes.
    expect(stateOf(20, 99.2)).toMatchObject({
      state: "over_threshold",
      reason: expect.stringContaining("weekly limit is at 99%"),
    });
    // Without a known pace only the session switch point applies.
    expect(stateOf(92, 99.2, 3, null)?.state).not.toBe("over_threshold");
  });

  it("moves a thread before its weekly limit runs out at the measured weekly pace", () => {
    const decision = rank({
      entries: [{ selection: david, enabled: true }],
      accounts: [account("claude-david.json", david.model, windows(20, 96))],
      load: () => ({ running: 2, burnPerThreadPerHour: 10, weeklyBurnPerThreadPerHour: 3 }),
    });
    // Two threads at 3%/h need 3.6% reserve (4% left stays); at 10%/h they need 5% (4% triggers).
    expect(decision.ranked[0]?.state).not.toBe("over_threshold");
    const faster = rank({
      entries: [{ selection: david, enabled: true }],
      accounts: [account("claude-david.json", david.model, windows(20, 96))],
      load: () => ({ running: 2, burnPerThreadPerHour: 10, weeklyBurnPerThreadPerHour: 10 }),
    });
    expect(faster.ranked[0]).toMatchObject({
      state: "over_threshold",
      reason: expect.stringContaining("weekly limit is at 96%"),
    });
  });

  it("runs into the limit while the weekly allowance still has to be spent", () => {
    const decision = rank({
      entries: [{ selection: david, enabled: true, sessionShareOfWeekly: 10 }],
      accounts: [account("claude-david.json", david.model, windows(97, 50, 4))],
      load: () => ({ running: 1, burnPerThreadPerHour: 30 }),
    });
    expect(decision.ranked[0]?.state).not.toBe("over_threshold");
    expect(decision.ranked[0]?.weeklySlackSessions).toBeLessThan(0);
  });

  it("counts only active hours for the weekly rule when they are set", () => {
    expect(usableHours(now, now + 24 * 3_600_000)).toBe(24);
    const utc = DateTime.zoneMakeOffset(0);
    const midnight = Date.parse("2026-11-21T00:00:00.000Z");
    const day = midnight + 24 * 3_600_000;
    expect(usableHours(midnight, day, { start: 7, end: 24 }, utc)).toBe(17);
    expect(usableHours(midnight, day, { start: 22, end: 6 }, utc)).toBe(8);
  });

  it("starts the next thread elsewhere only when the running ones reach the switch point within the hour", () => {
    const rankAt = (davidSession: number) =>
      rank({
        entries: [
          { selection: david, enabled: true },
          { selection: one, enabled: true },
        ],
        accounts: [
          account("claude-david.json", david.model, windows(davidSession, 20)),
          account("claude-1.json", one.model, windows(10, 20)),
        ],
        load: (selection) =>
          selection.model === david.model
            ? { running: 2, burnPerThreadPerHour: 6 }
            : { running: 0, burnPerThreadPerHour: 6 },
      });
    // 6%/h × 3 threads: 80% reaches 95% in 50 min; 50% only by the reset, 2.5 h away.
    const soon = rankAt(80);
    expect(soon.next).toEqual(one);
    expect(soon.ranked[1]).toMatchObject({ selection: david, state: "full" });
    expect(soon.ranked[1]?.runwayMinutes).toBeCloseTo(50);
    expect(rankAt(50).next).toEqual(david);
  });

  it("paces a pool by its members, not by the member it fills now", () => {
    const pool = (session: number): ServerProviderUsageWindow[] => [
      {
        id: "primary",
        kind: "session",
        label: "Session",
        usedPercent: session,
        resetsAt: hours(700),
        windowDurationMins: 0,
      },
      { id: "secondary", kind: "monthly", label: "Monthly", usedPercent: 19 },
    ];
    const rankAt = (session: number) =>
      rank({
        entries: [
          { selection: david, enabled: true },
          { selection: one, enabled: true },
        ],
        accounts: [
          account("claude-david.json", david.model, pool(session)),
          account("claude-1.json", one.model, windows(10, 20)),
        ],
        load: () => ({ running: 3, burnPerThreadPerHour: 10 }),
      });
    expect(rankAt(97).ranked[0]).toMatchObject({ selection: david, state: "ok" });
    expect(rankAt(97).next).toEqual(david);
    expect(rankAt(100).next).toEqual(one);
  });

  it("falls back to a full account rather than none", () => {
    const decision = rank({
      entries: [{ selection: david, enabled: true }],
      accounts: [account("claude-david.json", david.model, windows(80, 20))],
      load: () => ({ running: 3, burnPerThreadPerHour: 10 }),
    });
    expect(decision.next).toEqual(david);
  });

  it("skips turned-off and spent entries", () => {
    const decision = rank({
      entries: [
        { selection: david, enabled: false },
        { selection: one, enabled: true },
        { selection: alex, enabled: true },
      ],
      accounts: [
        account("claude-david.json", david.model, windows(0, 0)),
        account("claude-1.json", one.model, windows(100, 40)),
        account("claude-alex.json", alex.model, windows(30, 4)),
      ],
    });
    expect(decision.next).toEqual(alex);
    expect(decision.ranked.map((entry) => entry.state)).toEqual(["ok", "disabled", "exhausted"]);
  });

  it.each([
    { left: "both above", session: 60, weekly: 60, state: "ok", resets: undefined },
    { left: "5-hour at it", session: 78, weekly: 60, state: "over_threshold", resets: hours(3) },
    { left: "weekly at it", session: 60, weekly: 89.5, state: "over_threshold", resets: hours(72) },
    // Both must reset before the account runs again.
    { left: "both at it", session: 90, weekly: 95, state: "over_threshold", resets: hours(72) },
  ])(
    "keeps an account's minimums with $left, and gives new work to the next one",
    ({ session, weekly, state, resets }) => {
      const decision = rank({
        rule: { minSessionPercent: 20, minWeeklyPercent: 10 },
        entries: [
          { selection: david, enabled: true },
          { selection: one, enabled: true },
        ],
        accounts: [
          account("david", david.model, windows(session, weekly)),
          account("one", one.model, windows(90, 10)),
        ],
      });
      const own = decision.ranked.find((entry) => entry.selection.model === david.model);
      expect(own?.state).toBe(state);
      expect(own?.keepsMinimum?.resetsAt).toBe(resets);
      expect(decision.next).toEqual(resets === undefined ? david : one);
    },
  );

  it.each([
    { left: "above it", used: 60, id: "api_credit", state: "ok" },
    { left: "at it", used: 80, id: "api_credit", state: "over_threshold" },
    { left: "spent", used: 100, id: "api_credit", state: "exhausted" },
    // A plan's API credit pays for everything but Claude Code.
    { left: "unusable", used: 0, id: "api_credit_without_claude_code", state: "unavailable" },
  ])("keeps an API key's credit minimum with the credit $left", ({ used, id, state }) => {
    const decision = rank({
      rule: { minCreditPercent: 20 },
      entries: [
        { selection: david, enabled: true },
        { selection: one, enabled: true },
      ],
      accounts: [
        account("david", david.model, [{ id, kind: "other", label: "Credit", usedPercent: used }]),
        account("one", one.model, windows(10, 10)),
      ],
    });
    const own = decision.ranked.find((entry) => entry.selection.model === david.model);
    expect(own?.state).toBe(state);
    expect(decision.next).toEqual(state === "ok" ? david : one);
  });

  it("leaves a minimum room for the pace of the threads running there", () => {
    const own = (running: number, minSessionPercent: number, session: number) =>
      rank({
        rule: { minSessionPercent },
        entries: [{ selection: david, enabled: true }],
        accounts: [account("david", david.model, windows(session, 10))],
        load: () => ({ running, burnPerThreadPerHour: 50 }),
      }).ranked.find((entry) => entry.selection.model === david.model);
    // 50% an hour for six minutes is 5% a thread, on top of the 3% floor.
    expect(own(1, 20, 70)?.state).not.toBe("over_threshold");
    expect(own(3, 20, 70)?.state).toBe("over_threshold");
    // A minimum close to everything still lets the rest be used.
    expect(own(3, 90, 0)?.keepsMinimum).toBeUndefined();
  });

  it("reads a window whose reset has passed as unused", () => {
    const decision = rank({
      entries: [{ selection: david, enabled: true }],
      accounts: [
        account("claude-david.json", david.model, [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: hours(-1),
          },
        ]),
      ],
    });
    expect(decision.ranked[0]).toMatchObject({ state: "ok", session: { usedPercent: 0 } });
  });
});

describe("placementWaitsForReset", () => {
  const decision = (davidSlack: number) => ({
    id: "coding",
    label: "Coding",
    next: david,
    ranked: [
      {
        selection: david,
        state: "promoted" as const,
        reason: "",
        runningThreads: 0,
        weeklySlackSessions: davidSlack,
      },
      { selection: one, state: "exhausted" as const, reason: "", runningThreads: 0 },
    ],
  });
  const waits = (davidSlack: number, resetMinutes: number) =>
    placementWaitsForReset({
      decision: decision(davidSlack),
      policy: DEFAULT_PLACEMENT_POLICY,
      current: one,
      failedAtMs: now,
      resetAtMs: now + resetMinutes * 60_000,
    });

  it("waits for a limit that resets within 30 minutes while no account is urgent", () => {
    expect(waits(2.5, 20)).toBe(true);
    expect(waits(2.5, 45)).toBe(false);
  });

  it("moves at once when another account would waste its weekly allowance", () => {
    expect(waits(1, 20)).toBe(false);
  });
});

describe("placementSelectionOutOfUsage", () => {
  it("is true while a window that limits the model is spent, until it resets", () => {
    const sources = hub([
      account("claude-david.json", david.model, windows(10, 100, 1)),
      account("claude-1.json", one.model, windows(97, 20)),
    ]);
    expect(placementSelectionOutOfUsage(david, [provider], sources, now)).toBe(true);
    expect(placementSelectionOutOfUsage(one, [provider], sources, now)).toBe(false);
    expect(placementSelectionOutOfUsage(david, [provider], sources, now + 2 * 3_600_000)).toBe(
      false,
    );
  });

  it("counts the sliver a provider leaves when it stops serving as spent", () => {
    // Antigravity's Gemini bucket read 99.768% for hours on 2026-12-04 and served nothing.
    const sliver = hub([
      account("claude-david.json", david.model, windows(10, 99.768, 1)),
      account("claude-1.json", one.model, windows(10, 99.4, 1)),
    ]);
    expect(placementSelectionOutOfUsage(david, [provider], sliver, now)).toBe(true);
    expect(placementSelectionOutOfUsage(one, [provider], sliver, now)).toBe(false);
  });

  it("reads an Antigravity account the hub routes", () => {
    const agy = { instanceId: ProviderInstanceId.make("agy-pooled"), model: "agy-david/gemini" };
    const sources = hub([
      {
        ...account("agy-david.json", agy.model, [
          { id: "gemini", kind: "session", label: "Gemini", usedPercent: 100 },
        ]),
        driver: ProviderDriverKind.make("antigravity"),
      },
    ]);
    expect(placementSelectionOutOfUsage(agy, [provider], sources, now)).toBe(true);
  });
});

describe("placementBankedReset", () => {
  const option = (refills: "session" | "weekly" | "fable" | "full") => ({
    creditId: refills,
    label: refills,
    description: refills,
    refills,
    availableCount: 1,
  });
  const reset = (
    limits: ServerProviderUsageWindow[],
    resetCredits: UsageLimitSourceAccount["usageLimits"]["resetCredits"],
  ) => {
    const base = account("david", david.model, limits);
    const sources = hub([{ ...base, usageLimits: { ...base.usageLimits, resetCredits } }]).map(
      (source) => ({ ...source, origin: "http://hub" }),
    );
    const through = (endpoint: string) => {
      const instance = { ...provider, auth: { ...provider.auth, endpoint } };
      const input = placementBankedReset(david, [instance], sources, now)?.input;
      return input && "creditId" in input ? input.creditId : null;
    };
    // A hub the instance does not send to can list the same model for someone else's account.
    expect(through("http://other")).toBeNull();
    return through("http://hub");
  };
  const claudeCredits = (...refills: Parameters<typeof option>[0][]) => ({
    availableCount: refills.length,
    options: refills.map(option),
  });

  it.each([
    { spent: windows(99, 99), banked: ["full"] as const, uses: null },
    // A spent session ends by itself within hours, so nothing is used on it.
    { spent: windows(100, 40), banked: ["full", "session"] as const, uses: null },
    { spent: windows(40, 100), banked: ["full", "weekly"] as const, uses: "weekly" },
    { spent: windows(100, 100), banked: ["session", "weekly", "full"] as const, uses: "full" },
    // A 5-hour reset does nothing for a spent week.
    { spent: windows(100, 100), banked: ["session"] as const, uses: null },
    // Its reset has passed, so the account already has room.
    { spent: windows(40, 100, -1), banked: ["full"] as const, uses: null },
  ])("spends $uses of $banked", ({ spent, banked, uses }) => {
    expect(reset(spent, claudeCredits(...banked))).toBe(uses);
  });

  it("takes the next credit where one reset clears every window", () => {
    expect(reset(windows(40, 100), { availableCount: 2, nextCreditId: "c-1" })).toBe("c-1");
    expect(reset(windows(100, 40), { availableCount: 2, nextCreditId: "c-1" })).toBeNull();
    expect(reset(windows(40, 100), { availableCount: 0 })).toBeNull();
  });

  it("uses none while a pool has an account whose usage is unknown", () => {
    const spent = account("a", david.model, windows(40, 100));
    const resetCredits = { availableCount: 1, nextCreditId: "c-1" };
    const pool = (...members: UsageLimitSourceAccount[]) =>
      placementBankedReset(
        david,
        [{ ...provider, auth: { ...provider.auth, endpoint: "http://hub" } }],
        hub([{ ...spent, usageLimits: { ...spent.usageLimits, resetCredits } }, ...members]).map(
          (source) => ({ ...source, origin: "http://hub" }),
        ),
        now,
      );
    const unread = account("b", david.model, []);
    expect(pool()).not.toBeNull();
    expect(
      pool({
        ...unread,
        usageLimits: { ...unread.usageLimits, unavailable: { reason: "probeFailed" } },
      }),
    ).toBeNull();
  });
});

describe("placementMoveTarget", () => {
  const decision = rank({
    entries: [
      { selection: david, enabled: true },
      { selection: one, enabled: true },
    ],
    accounts: [
      account("claude-david.json", david.model, windows(96, 50)),
      account("claude-1.json", one.model, windows(10, 20)),
    ],
  });

  it("moves a thread off an account past the switch point", () => {
    expect(placementMoveTarget(decision, david)).toMatchObject({ to: one });
  });

  it("leaves a thread on an account that can still run", () => {
    expect(placementMoveTarget(decision, one)).toBeNull();
  });

  it("moves a thread whose model is not in the profile", () => {
    expect(placementMoveTarget(decision, alex)?.reason).toContain("not part of");
  });
  it("plans a move only onto an account that lasts with the moved work", () => {
    const planned = (withAlex: boolean) =>
      rank({
        entries: [
          { selection: david, enabled: true },
          { selection: one, enabled: true },
          ...(withAlex ? [{ selection: alex, enabled: true }] : []),
        ],
        accounts: [
          account("claude-david.json", david.model, windows(96, 50)),
          // 5% of the week left lasts 50 minutes at the moved work's 6% per hour.
          account("claude-1.json", one.model, windows(10, 95, 40)),
          account("claude-alex.json", alex.model, windows(10, 20)),
        ],
        load: () => ({ running: 0, modelPace: { session: 20, weekly: 6 } }),
      });
    expect(placementMoveTarget(planned(true), david, { planned: true })).toMatchObject({
      to: alex,
    });
    expect(placementMoveTarget(planned(false), david, { planned: true })).toBeNull();
    // A thread that already hit its limit takes any account that runs.
    expect(placementMoveTarget(planned(false), david)).toMatchObject({ to: one });
  });
});

describe("placementReturnTarget", () => {
  // claude-alex ranks first and has room again; the thread fell back to claude-1 earlier.
  const decision = rank({
    entries: [
      { selection: alex, enabled: true },
      { selection: one, enabled: true },
    ],
    accounts: [
      account("claude-alex.json", alex.model, windows(10, 20)),
      account("claude-1.json", one.model, windows(10, 20)),
    ],
  });
  const idle = PLACEMENT_RETURN_IDLE_MS;

  it("returns an idle thread to the higher-ranked account", () => {
    expect(placementReturnTarget(decision, one, idle)).toMatchObject({ to: alex });
  });

  it("keeps a recently active thread where its prompt cache is", () => {
    expect(placementReturnTarget(decision, one, idle - 1)).toBeNull();
  });

  it("keeps a thread already on the pick", () => {
    expect(placementReturnTarget(decision, alex, idle)).toBeNull();
  });

  it("never returns across provider instances", () => {
    const codex = { ...alex, instanceId: ProviderInstanceId.make("codex") };
    expect(placementReturnTarget({ ...decision, next: codex }, one, idle)).toBeNull();
  });

  it("does nothing when no entry can run", () => {
    expect(placementReturnTarget({ ...decision, next: null }, one, idle)).toBeNull();
  });

  it("keeps a thread on its preferred account when that account only predicts full", () => {
    const busy = rank({
      entries: [
        { selection: alex, enabled: true },
        { selection: david, enabled: true },
      ],
      accounts: [
        account("claude-alex.json", alex.model, windows(70, 20)),
        account("claude-david.json", david.model, windows(10, 20)),
      ],
      load: (selection) =>
        selection.model === alex.model
          ? { running: 4, burnPerThreadPerHour: 6 }
          : { running: 0, burnPerThreadPerHour: 6 },
    });
    expect(busy.next).toEqual(david);
    expect(placementReturnTarget(busy, alex, idle)).toBeNull();
  });
});

describe("placement tags", () => {
  it("round-trips the profile id", () => {
    expect(placementProfileOfTags(["x", placementTag("review")])).toBe("review");
    expect(placementProfileOfTags(["x"])).toBeNull();
  });

  it("finds a profile by id or by its label in any case", () => {
    const entries: PlacementProfile["entries"] = [];
    const profiles = {
      "610e2742": { label: "Anthropic", entries },
      review: { label: "Review", entries },
      a: { label: "Twin", entries },
      b: { label: "twin", entries },
    };
    expect(resolvePlacementProfileId(profiles, "review")).toBe("review");
    expect(resolvePlacementProfileId(profiles, "anthropic")).toBe("610e2742");
    expect(resolvePlacementProfileId(profiles, "twin")).toBeNull();
    expect(resolvePlacementProfileId(profiles, "google")).toBeNull();
  });
});

describe("resolvePlacementProfile", () => {
  it("puts a listed profile's accounts in its place, each account once", () => {
    const profiles: Record<string, PlacementProfile> = {
      all: {
        label: "All",
        entries: [
          { profile: "anthropic", enabled: true },
          { selection: alex, enabled: false },
          { profile: "spare", enabled: true },
          { profile: "off", enabled: false },
          { profile: "missing", enabled: true },
        ],
      },
      anthropic: { label: "Anthropic", entries: [{ selection: david, enabled: true }] },
      spare: {
        label: "Spare",
        entries: [
          { selection: one, enabled: true },
          { selection: alex, enabled: true },
          // A stored loop resolves anyway; saving one is refused.
          { profile: "all", enabled: true },
        ],
      },
      off: { label: "Off", entries: [{ selection: claude("claude-off/opus"), enabled: true }] },
    };
    expect(resolvePlacementProfile(profiles, "all")?.entries).toEqual([
      { selection: david, enabled: true },
      { selection: alex, enabled: false },
      { selection: one, enabled: true },
    ]);
    expect(resolvePlacementProfile(profiles, "missing")).toBeUndefined();
  });
});

describe("placement provider", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    placementProfiles: { coding: profile([{ selection: david, enabled: true }]) },
  };

  it("lists one model per profile and replaces a stored snapshot under its id", () => {
    const stale = { ...provider, instanceId: PLACEMENT_INSTANCE_ID, status: "error" as const };
    const providers = withPlacementProvider([provider, stale], settings, "2026-11-21T14:00:00Z");
    expect(providers).toHaveLength(2);
    expect(providers[1]).toMatchObject({
      instanceId: PLACEMENT_INSTANCE_ID,
      displayName: "Profiles",
      status: "ready",
      models: [{ slug: "coding", name: "Coding", supportsTextGeneration: true }],
    });
  });

  it("offers a picked profile's commands and skills from its first usable account", () => {
    const codexInstance = ProviderInstanceId.make("codex");
    const skill = { name: "review", path: "/skills/review", enabled: true };
    const claudeAccount = { ...provider, skills: [skill] };
    const signedOutCodex = {
      ...provider,
      instanceId: codexInstance,
      auth: { status: "unauthenticated" as const },
      slashCommands: [{ name: "status" }],
    };
    const providers = [signedOutCodex, claudeAccount];
    const profiles = {
      coding: profile([
        { selection: { instanceId: ProviderInstanceId.make("gone"), model: "x" }, enabled: true },
        { selection: { instanceId: codexInstance, model: "gpt-5.4" }, enabled: true },
        { selection: david, enabled: true },
      ]),
      off: profile([{ selection: david, enabled: false }]),
    };
    const pick = (model: string) =>
      placementCommandProvider(providers, { instanceId: PLACEMENT_INSTANCE_ID, model }, profiles);
    expect(pick("coding")?.skills).toEqual([skill]);
    expect(pick("off")).toBeNull();
    expect(pick("missing")).toBeNull();
    expect(placementCommandProvider(providers, david, profiles)).toBeNull();
    // With no account up, the first one still says what the profile runs.
    expect(
      placementCommandProvider(
        [signedOutCodex],
        { instanceId: PLACEMENT_INSTANCE_ID, model: "coding" },
        profiles,
      )?.slashCommands,
    ).toEqual([{ name: "status" }]);
  });

  it("is absent without profiles", () => {
    expect(withPlacementProvider([provider], DEFAULT_SERVER_SETTINGS, "x")).toEqual([provider]);
    expect(withPlacementInstanceSetting(DEFAULT_SERVER_SETTINGS)).toBe(DEFAULT_SERVER_SETTINGS);
  });

  it("turns the instance on for clients", () => {
    expect(withPlacementInstanceSetting(settings).providerInstances[PLACEMENT_INSTANCE_ID]).toEqual(
      expect.objectContaining({ enabled: true }),
    );
  });

  it("keeps an existing run near reset and moves no work there", () => {
    const decision = rank({
      entries: [
        { selection: one, enabled: true },
        { selection: david, enabled: true },
      ],
      accounts: [
        account("claude-1.json", one.model, windows(97, 20, 72, 29 / 60)),
        account("claude-david.json", david.model, windows(100, 20)),
      ],
    });
    expect(decision.ranked[0]).toMatchObject({
      selection: one,
      state: "ok",
      acceptsNewWork: false,
    });
    expect(placementMoveTarget(decision, one)).toBeNull();
    expect(placementMoveTarget(decision, david)).toBeNull();
    expect(decision.next).toBeNull();
    // With no account free a turn still starts, and runs into the limit on its own account.
    expect(placementAdmission(decision, one)).toEqual(one);
  });

  it("starts new work on the account that resets first when none is free", () => {
    const decision = rank({
      entries: [
        { selection: alex, enabled: false },
        { selection: one, enabled: true },
        { selection: david, enabled: true },
      ],
      accounts: [
        account("claude-alex.json", alex.model, windows(0, 0)),
        account("claude-1.json", one.model, windows(100, 20, 72, 4)),
        account("claude-david.json", david.model, windows(100, 20, 72, 1)),
      ],
    });
    expect(decision.next).toBeNull();
    expect(placementAdmission(decision)).toEqual(david);
    expect(placementAdmission(decision, one)).toEqual(one);
    expect(placementAdmission(decision, alex)).toEqual(david);
    // A gateway pool can report its reset only in a window without a duration.
    const pooled = rank({
      entries: [
        { selection: one, enabled: true },
        { selection: david, enabled: true },
      ],
      accounts: [
        account("claude-1.json", one.model, windows(100, 20, 72, 4)),
        account("claude-david.json", david.model, [
          {
            id: "pool",
            kind: "session",
            label: "Pool",
            usedPercent: 100,
            windowDurationMins: 0,
            resetsAt: hours(1),
          },
        ]),
      ],
    });
    expect(pooled.next).toBeNull();
    expect(placementAdmission(pooled)).toEqual(david);
    // A spent weekly window with no reset outweighs a session that resets soon.
    const unknownWeekly = rank({
      entries: [
        { selection: david, enabled: true },
        { selection: one, enabled: true },
      ],
      accounts: [
        account("claude-david.json", david.model, [
          { ...windows(100, 0, 72, 1)[0]! },
          { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 100 },
        ]),
        account("claude-1.json", one.model, windows(100, 20, 72, 4)),
      ],
    });
    expect(placementAdmission(unknownWeekly)).toEqual(one);
    expect(
      placementWaitTarget({
        ...decision,
        ranked: decision.ranked.filter((entry) => entry.state === "disabled"),
      }),
    ).toBeNull();
  });

  it("displays a pending pick of another account as itself", () => {
    const profiles = {
      coding: profile([
        { selection: david, enabled: true },
        { selection: one, enabled: true },
      ]),
    };
    const display = (selection: ModelSelection) =>
      placementDisplaySelection({
        selection,
        tags: ["placement:coding"],
        placementProfiles: profiles,
        current: david,
      });
    expect(display(one)).toEqual(one);
    expect(display(david)).toEqual({ instanceId: PLACEMENT_INSTANCE_ID, model: "coding" });
  });

  it("displays the profile while a tagged thread runs on one of its accounts", () => {
    const profiles = {
      coding: profile([
        { selection: david, enabled: true },
        { selection: one, enabled: true },
      ]),
    };
    expect(
      placementDisplaySelection({
        selection: david,
        tags: ["placement:coding"],
        placementProfiles: profiles,
      }),
    ).toEqual({ instanceId: PLACEMENT_INSTANCE_ID, model: "coding" });
    expect(
      placementDisplaySelection({
        selection: alex,
        tags: ["placement:coding"],
        placementProfiles: profiles,
      }),
    ).toEqual(alex);
    expect(
      placementDisplaySelection({
        selection: david,
        tags: [],
        placementProfiles: profiles,
      }),
    ).toEqual(david);
  });
});
