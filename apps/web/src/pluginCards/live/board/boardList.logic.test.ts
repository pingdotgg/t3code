import {
  EnvironmentId,
  PluginCardId,
  ThreadId,
  type PluginBoardColumn,
  type PluginClosedInitiative,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBoardCards,
  initiativeActivityAt,
  isQuiet,
  matchesProjectRoot,
  suggestedOutcome,
  type BoardCard,
  type BoardEnvironmentInput,
  type BoardFilters,
} from "./boardList.logic";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const ago = (days: number, extraMs = 0) => new Date(NOW - days * DAY_MS - extraMs).toISOString();

const alpha = EnvironmentId.make("alpha");
const beta = EnvironmentId.make("beta");
const orchestrator = ThreadId.make("thread-orchestrator");
const partThread = ThreadId.make("thread-part");
const noFilters: BoardFilters = { environmentId: null, projectRoot: null };

function initiative(overrides: Partial<PluginLiveInitiative> = {}): PluginLiveInitiative {
  return {
    slug: "checkout",
    title: "Checkout retries",
    closed: false,
    wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 0 },
    settled: { count: 0, total: 0 },
    running: 0,
    openDecisions: 0,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf: ago(0),
    parts: [],
    lastLedgerEventAt: ago(1),
    lastDecisionActivityAt: null,
    checkout: null,
    repoRoots: [],
    ...overrides,
  };
}

function decision(overrides: Partial<PluginLiveDecision> = {}): PluginLiveDecision {
  return {
    cardId: PluginCardId.make("dispatch.decision:one"),
    decisionId: "one",
    dir: "/work/checkout",
    kind: "choice",
    question: "Ship it?",
    initiative: "checkout",
    part: "p1",
    threadId: null,
    needsPerson: false,
    raisedAt: ago(1),
    applyAfter: ago(0),
    ...overrides,
  };
}

function closedInitiative(overrides: Partial<PluginClosedInitiative> = {}): PluginClosedInitiative {
  return {
    slug: "billing",
    title: "Billing cleanup",
    outcome: "verified",
    closedAt: ago(1),
    note: null,
    repoRoots: [],
    ...overrides,
  };
}

function state(overrides: Partial<PluginLiveState> = {}): PluginLiveState {
  return {
    asOf: ago(0),
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    closedInitiatives: [],
    board: { revision: 0, placements: [], quietAfterDays: 7 },
    readAt: ago(0),
    readFailure: null,
    ...overrides,
  };
}

function environment(
  liveState: PluginLiveState | null,
  overrides: Partial<BoardEnvironmentInput> = {},
): BoardEnvironmentInput {
  return {
    environmentId: alpha,
    label: "Alpha",
    online: true,
    state: liveState,
    memberActivity: new Map(),
    ...overrides,
  };
}

function omit<T extends object, K extends keyof T>(
  value: T,
  ...keys: ReadonlyArray<K>
): Omit<T, K> {
  const copy: Partial<T> = { ...value };
  for (const key of keys) delete copy[key];
  return copy as Omit<T, K>;
}

const sectionOf = (cards: ReadonlyArray<BoardCard>, slug: string) =>
  cards.find((card) => card.slug === slug)?.section;

function boardWith(
  initiatives: ReadonlyArray<PluginLiveInitiative>,
  overrides: Partial<PluginLiveState> = {},
  env: Partial<BoardEnvironmentInput> = {},
) {
  return buildBoardCards([environment(state({ initiatives, ...overrides }), env)], noFilters, NOW);
}

describe("isQuiet", () => {
  const base = {
    activityAt: ago(10),
    waitingDecisions: 0,
    running: 0,
    quietAfterDays: 7,
    evaluatedAtMs: NOW,
  };

  it.each([
    ["older than the setting", { activityAt: ago(7, 1) }, true],
    ["exactly the setting", { activityAt: ago(7) }, false],
    ["one millisecond inside the setting", { activityAt: ago(7, -1) }, false],
    ["a different setting moves the line", { activityAt: ago(3), quietAfterDays: 2 }, true],
    ["a waiting decision", { waitingDecisions: 1 }, false],
    ["a running part", { running: 1 }, false],
    ["the setting off", { quietAfterDays: null }, false],
    ["unknown activity", { activityAt: null }, false],
    ["unparseable activity", { activityAt: "not a date" }, false],
    ["unknown evaluation time", { evaluatedAtMs: Number.NaN }, false],
    ["activity after the evaluation time", { activityAt: ago(-1) }, false],
  ] as const)("%s", (_name, overrides, expected) => {
    expect(isQuiet({ ...base, ...overrides })).toBe(expected);
  });
});

describe("quiet section", () => {
  it("places an idle initiative older than the setting in quiet and a recent one in next", () => {
    const cards = boardWith([
      initiative({ slug: "old", lastLedgerEventAt: ago(8) }),
      initiative({ slug: "fresh", lastLedgerEventAt: ago(6) }),
    ]);
    expect([sectionOf(cards, "old"), sectionOf(cards, "fresh")]).toEqual(["quiet", "next"]);
  });

  it("keeps the placed column on a quiet card so it returns there", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(8) })], {
      board: {
        revision: 1,
        placements: [{ slug: "checkout", column: "now", movedAt: ago(9) }],
        quietAfterDays: 7,
      },
    });
    expect(cards[0]).toMatchObject({ section: "quiet", column: "now" });
  });

  it("keeps an old initiative out of quiet while a decision waits on a person", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(30) })], {
      decisions: [decision({ waitsOnPerson: true })],
    });
    expect(cards[0]).toMatchObject({ section: "next", waitingDecisions: 1 });
  });

  it.each([
    ["waitsOnPerson false", { waitsOnPerson: false, needsPerson: true }, 0],
    ["waitsOnPerson true", { waitsOnPerson: true, applyAfter: ago(0) }, 1],
    ["absent field with needsPerson", { needsPerson: true, applyAfter: ago(0) }, 1],
    ["absent field with no apply-after time", { needsPerson: false, applyAfter: null }, 1],
    ["absent field with a default pending", { needsPerson: false, applyAfter: ago(0) }, 0],
    ["another initiative's decision", { waitsOnPerson: true, initiative: "billing" }, 0],
    ["a decision with no initiative", { waitsOnPerson: true, initiative: null }, 0],
  ] as const)("counts a decision with %s", (_name, overrides, expected) => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(30) })], {
      decisions: [decision(overrides)],
    });
    expect(cards[0]?.waitingDecisions).toBe(expected);
    expect(cards[0]?.section).toBe(expected > 0 ? "next" : "quiet");
  });

  it("counts waiting decisions per initiative", () => {
    const cards = boardWith(
      [initiative({ slug: "a", title: "A" }), initiative({ slug: "b", title: "B" })],
      {
        decisions: [
          decision({ cardId: PluginCardId.make("d1"), initiative: "a", waitsOnPerson: true }),
          decision({ cardId: PluginCardId.make("d2"), initiative: "a", waitsOnPerson: true }),
          decision({ cardId: PluginCardId.make("d3"), initiative: "b", waitsOnPerson: true }),
        ],
      },
    );
    expect(cards.map(({ slug, waitingDecisions }) => [slug, waitingDecisions])).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
  });

  it("keeps an old initiative out of quiet while a part runs", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(30), running: 1 })]);
    expect(cards[0]).toMatchObject({ section: "next", running: 1 });
  });

  it("never goes quiet when the setting is off", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(400) })], {
      board: { revision: 0, placements: [], quietAfterDays: null },
    });
    expect(cards[0]?.section).toBe("next");
  });

  it("never goes quiet on an older server that sends no board state", () => {
    const cards = buildBoardCards(
      [
        environment(
          omit(state({ initiatives: [initiative({ lastLedgerEventAt: ago(400) })] }), "board"),
        ),
      ],
      noFilters,
      NOW,
    );
    expect(cards[0]?.section).toBe("next");
  });

  it.each([
    ["no ledger or decision time and no thread activity", null, null],
    ["unparseable times", "garbage", "garbage"],
  ] as const)("never goes quiet with %s", (_name, ledger, decisionAt) => {
    const cards = boardWith([
      initiative({ lastLedgerEventAt: ledger, lastDecisionActivityAt: decisionAt }),
    ]);
    expect(cards[0]).toMatchObject({ section: "next", activityAt: null });
  });

  it("keeps a card out of quiet when a member thread was active inside the window", () => {
    const stale = initiative({
      lastLedgerEventAt: ago(30),
      orchestratorThreadId: orchestrator,
      parts: [{ id: "p1", title: "Part", wave: 1, status: "specced", threadIds: [partThread] }],
    });
    const quiet = boardWith([stale]);
    const viaOrchestrator = boardWith(
      [stale],
      {},
      {
        memberActivity: new Map([[orchestrator, ago(2)]]),
      },
    );
    const viaPart = boardWith([stale], {}, { memberActivity: new Map([[partThread, ago(2)]]) });
    const staleThreads = boardWith(
      [stale],
      {},
      {
        memberActivity: new Map([
          [orchestrator, ago(20)],
          [partThread, null],
        ]),
      },
    );
    expect(quiet[0]?.section).toBe("quiet");
    expect(viaOrchestrator[0]).toMatchObject({ section: "next", activityAt: ago(2) });
    expect(viaPart[0]).toMatchObject({ section: "next", activityAt: ago(2) });
    expect(staleThreads[0]).toMatchObject({ section: "quiet", activityAt: ago(20) });
  });

  it("keeps a card out of quiet when a decision was raised or resolved inside the window", () => {
    const cards = boardWith([
      initiative({ lastLedgerEventAt: ago(30), lastDecisionActivityAt: ago(3) }),
    ]);
    expect(cards[0]).toMatchObject({ section: "next", activityAt: ago(3) });
  });

  describe("evaluated at the last successful read", () => {
    const idleSince = initiative({ lastLedgerEventAt: ago(20) });
    // Read 19 days ago, when the card had been idle for one day.
    const readThen = ago(19);

    it("does not turn a card quiet that was active at the last read when the read failed", () => {
      const cards = boardWith([idleSince], {
        readAt: readThen,
        readFailure: { at: ago(0), detail: "dp exited 1" },
      });
      expect(cards[0]?.section).toBe("next");
    });

    it("does not turn a card quiet that was active at the last read when offline", () => {
      const cards = boardWith([idleSince], { readAt: readThen }, { online: false });
      expect(cards[0]?.section).toBe("next");
    });

    it("still tucks away a card that was already quiet at the last read", () => {
      const cards = boardWith([initiative({ lastLedgerEventAt: ago(30) })], {
        readAt: ago(19),
        readFailure: { at: ago(0), detail: "dp exited 1" },
      });
      expect(cards[0]?.section).toBe("quiet");
    });

    it("evaluates at the read time even when it is the failure that is recent", () => {
      const cards = boardWith([idleSince], {
        readAt: ago(10),
        readFailure: { at: ago(0), detail: "dp exited 1" },
      });
      expect(cards[0]?.section).toBe("quiet");
    });

    it("never goes quiet when the read time is missing", () => {
      const cards = buildBoardCards(
        [
          environment(omit(state({ initiatives: [idleSince] }), "readAt"), {
            online: false,
          }),
        ],
        noFilters,
        NOW,
      );
      expect(cards[0]?.section).toBe("next");
    });

    it("evaluates at the current time when online and the last read succeeded", () => {
      const cards = boardWith([idleSince], { readAt: readThen, readFailure: null });
      expect(cards[0]?.section).toBe("quiet");
    });
  });
});

describe("columns", () => {
  it("puts an initiative with no stored placement in next", () => {
    expect(boardWith([initiative()])[0]).toMatchObject({ section: "next", column: "next" });
  });

  it.each(["now", "next", "later", "parked"] as const satisfies ReadonlyArray<PluginBoardColumn>)(
    "uses the stored %s placement",
    (column) => {
      const cards = boardWith([initiative()], {
        board: {
          revision: 3,
          placements: [{ slug: "checkout", column, movedAt: ago(1) }],
          quietAfterDays: 7,
        },
      });
      expect(cards[0]).toMatchObject({ section: column, column });
    },
  );

  it("ignores a placement stored for a different initiative", () => {
    const cards = boardWith([initiative()], {
      board: {
        revision: 3,
        placements: [{ slug: "billing", column: "parked", movedAt: ago(1) }],
        quietAfterDays: 7,
      },
    });
    expect(cards[0]?.section).toBe("next");
  });

  it("falls back to next on an older server that sends no board state", () => {
    const cards = buildBoardCards(
      [environment(omit(state({ initiatives: [initiative()] }), "board"))],
      noFilters,
      NOW,
    );
    expect(cards[0]?.section).toBe("next");
  });
});

describe("closed window", () => {
  const closedWith = (closed: PluginClosedInitiative, days: number | null = 7) =>
    boardWith([], {
      closedInitiatives: [closed],
      board: { revision: 0, placements: [], quietAfterDays: days },
    });

  it.each([
    ["verified", "done"],
    ["unverified", "done"],
    ["dropped", "dropped"],
  ] as const)("shows a %s close in %s", (outcome, section) => {
    expect(closedWith(closedInitiative({ outcome }))[0]).toMatchObject({
      section,
      column: null,
      closed: { outcome },
      activityAt: ago(1),
    });
  });

  it.each([
    ["exactly the setting", ago(7), 7, true],
    ["a millisecond past the setting", ago(7, 1), 7, false],
    ["a shorter setting", ago(3, 1), 3, false],
    ["inside a shorter setting", ago(2), 3, true],
    ["a week ago with the setting off", ago(7), null, true],
    ["past the default week with the setting off", ago(7, 1), null, false],
    ["a closure time in the future", ago(-1), 7, true],
  ] as const)("closed %s", (_name, closedAt, days, visible) => {
    const cards = closedWith(closedInitiative({ closedAt }), days);
    expect(cards).toHaveLength(visible ? 1 : 0);
  });

  it("hides a close with no closure time", () => {
    expect(closedWith(closedInitiative({ closedAt: null }))).toHaveLength(0);
  });

  it("hides a close whose time cannot be read", () => {
    expect(closedWith(closedInitiative({ closedAt: "garbage" }))).toHaveLength(0);
  });

  it("measures the window from the last read while offline", () => {
    const cards = boardWith(
      [],
      { closedInitiatives: [closedInitiative({ closedAt: ago(20) })], readAt: ago(15) },
      { online: false },
    );
    expect(cards).toHaveLength(1);
  });

  it("lists an initiative once when it is both open and closed", () => {
    const cards = boardWith([initiative({ slug: "billing" })], {
      closedInitiatives: [closedInitiative()],
    });
    expect(cards.map((card) => card.section)).toEqual(["next"]);
  });

  it("does not treat a closed live row as an open card", () => {
    expect(boardWith([initiative({ closed: true })])).toHaveLength(0);
  });
});

describe("card fields", () => {
  it("counts merged parts and takes the pair from the matching run", () => {
    const run = {
      slug: "checkout",
      state: "degraded",
      flags: [
        { kind: "heartbeat-late", raw: "heartbeat-late-12m" },
        { kind: "other", raw: "pair-degraded-driver-gone" },
      ],
    } as unknown as PluginRun;
    const other = { slug: "billing", state: "running", flags: [] } as unknown as PluginRun;
    const cards = boardWith(
      [
        initiative({
          parts: [
            { id: "a", title: null, wave: 1, status: "merged", threadIds: [] },
            { id: "b", title: null, wave: 1, status: "merged", threadIds: [] },
            { id: "c", title: null, wave: 2, status: "mr-open", threadIds: [] },
          ],
          checkout: "/work/checkout",
          repoRoots: ["/work/checkout"],
        }),
      ],
      { runs: [other, run] },
    );
    expect(cards[0]).toMatchObject({
      partsMerged: 2,
      partsTotal: 3,
      pairState: "degraded",
      pairFlags: ["heartbeat-late-12m", "pair-degraded-driver-gone"],
      checkout: "/work/checkout",
      repoRoots: ["/work/checkout"],
    });
  });

  it("counts the parts whose gate failed, apart from the merged ones", () => {
    const [card] = boardWith([
      initiative({
        parts: [
          { id: "a", title: null, wave: 1, status: "gate-fail", threadIds: [] },
          { id: "b", title: null, wave: 1, status: "gate-fail", threadIds: [] },
          { id: "c", title: null, wave: 1, status: "merged", threadIds: [] },
          { id: "d", title: null, wave: 2, status: "running", threadIds: [] },
        ],
      }),
    ]);
    expect(card).toMatchObject({ partsFailing: 2, partsMerged: 1, partsTotal: 4 });
  });

  it("counts no failing parts when none failed and for a closed initiative", () => {
    expect(
      boardWith([
        initiative({
          parts: [{ id: "a", title: null, wave: 1, status: "running", threadIds: [] }],
        }),
      ])[0]?.partsFailing,
    ).toBe(0);
    expect(boardWith([], { closedInitiatives: [closedInitiative()] })[0]?.partsFailing).toBe(0);
  });

  it("has no pair when no run matches or the server sends none", () => {
    expect(boardWith([initiative()])[0]).toMatchObject({ pairState: null, pairFlags: [] });
  });

  it("falls back to the slug when an initiative has no title", () => {
    expect(boardWith([initiative({ title: null })])[0]?.title).toBe("checkout");
  });

  it("is interactive only while the environment is online", () => {
    expect(boardWith([initiative()])[0]?.interactive).toBe(true);
    expect(boardWith([initiative()], {}, { online: false })[0]?.interactive).toBe(false);
    expect(
      boardWith([], { closedInitiatives: [closedInitiative()] }, { online: false })[0]?.interactive,
    ).toBe(false);
  });

  it("keys cards by environment and slug so equal slugs in two environments stay apart", () => {
    const cards = buildBoardCards(
      [
        environment(state({ initiatives: [initiative()] })),
        environment(state({ initiatives: [initiative()] }), { environmentId: beta }),
      ],
      noFilters,
      NOW,
    );
    expect(cards.map((card) => card.key).toSorted()).toEqual(["alpha:checkout", "beta:checkout"]);
  });

  it("skips an environment with no live state yet", () => {
    expect(buildBoardCards([environment(null)], noFilters, NOW)).toEqual([]);
  });
});

describe("filters", () => {
  const environments = [
    environment(
      state({
        initiatives: [initiative({ slug: "in-alpha", repoRoots: ["/a/b/app"] })],
        closedInitiatives: [closedInitiative({ slug: "closed-alpha", repoRoots: ["/a/b"] })],
      }),
    ),
    environment(state({ initiatives: [initiative({ slug: "in-beta", repoRoots: ["/a/bc"] })] }), {
      environmentId: beta,
    }),
  ];
  const slugs = (filters: BoardFilters) =>
    buildBoardCards(environments, filters, NOW)
      .map((card) => card.slug)
      .toSorted();

  it("returns every environment's cards with no filter", () => {
    expect(slugs(noFilters)).toEqual(["closed-alpha", "in-alpha", "in-beta"]);
  });

  it("keeps only the chosen environment", () => {
    expect(slugs({ environmentId: beta, projectRoot: null })).toEqual(["in-beta"]);
  });

  it("filters open and closed cards by project root without matching a sibling prefix", () => {
    expect(slugs({ environmentId: null, projectRoot: "/a/b" })).toEqual([
      "closed-alpha",
      "in-alpha",
    ]);
  });

  it("combines both filters", () => {
    expect(slugs({ environmentId: beta, projectRoot: "/a/b" })).toEqual([]);
  });

  it("drops cards that record no repo roots when a project root is chosen", () => {
    const cards = buildBoardCards(
      [environment(state({ initiatives: [omit(initiative(), "repoRoots")] }))],
      { environmentId: null, projectRoot: "/a/b" },
      NOW,
    );
    expect(cards).toEqual([]);
  });
});

describe("matchesProjectRoot", () => {
  it.each([
    ["the same path", ["/a/b"], "/a/b", true],
    ["a path below it", ["/a/b/c"], "/a/b", true],
    ["a sibling sharing the prefix", ["/a/bc"], "/a/b", false],
    ["a parent of it", ["/a"], "/a/b", false],
    ["any one of several roots", ["/x", "/a/b/c"], "/a/b", true],
    ["no roots", [], "/a/b", false],
    ["a trailing slash on the project root", ["/a/b/c"], "/a/b/", true],
    ["a trailing slash on the repo root", ["/a/b/"], "/a/b", true],
    ["a sibling with a trailing slash", ["/a/bc/"], "/a/b/", false],
    ["a windows path below it", ["C:\\a\\b\\c"], "C:\\a\\b", true],
    ["a windows sibling", ["C:\\a\\bc"], "C:\\a\\b", false],
    ["a different case", ["/A/B"], "/a/b", false],
    ["the filesystem root", ["/a/b"], "/", true],
    ["an empty project root", ["/a/b"], "", false],
  ] as const)("%s", (_name, roots, projectRoot, expected) => {
    expect(matchesProjectRoot(roots, projectRoot)).toBe(expected);
  });
});

describe("initiativeActivityAt", () => {
  it("is the newest of ledger, decision and member thread times", () => {
    const target = initiative({
      lastLedgerEventAt: ago(5),
      lastDecisionActivityAt: ago(4),
      orchestratorThreadId: orchestrator,
      parts: [{ id: "p", title: null, wave: 1, status: "running", threadIds: [partThread] }],
    });
    const activity = (ledger: string, member: Map<ThreadId, string | null>) =>
      initiativeActivityAt({ ...target, lastLedgerEventAt: ledger }, member);
    expect(activity(ago(5), new Map())).toBe(ago(4));
    expect(activity(ago(1), new Map())).toBe(ago(1));
    expect(activity(ago(5), new Map([[orchestrator, ago(2)]]))).toBe(ago(2));
    expect(activity(ago(5), new Map([[partThread, ago(3)]]))).toBe(ago(3));
  });

  it("ignores threads that do not belong to the initiative and times it cannot read", () => {
    const target = initiative({
      lastLedgerEventAt: "garbage",
      lastDecisionActivityAt: ago(9),
      orchestratorThreadId: orchestrator,
    });
    const memberActivity = new Map<ThreadId, string | null>([
      [ThreadId.make("stranger"), ago(0)],
      [orchestrator, null],
    ]);
    expect(initiativeActivityAt(target, memberActivity)).toBe(ago(9));
  });

  it("is null when nothing has a time", () => {
    expect(
      initiativeActivityAt(
        omit(initiative(), "lastLedgerEventAt", "lastDecisionActivityAt"),
        new Map(),
      ),
    ).toBeNull();
  });
});

describe("suggestedOutcome", () => {
  const card = (partsMerged: number, partsTotal: number, section: BoardCard["section"] = "next") =>
    ({ partsMerged, partsTotal, section }) as BoardCard;

  it.each([
    ["every part merged", 3, 3, "next", "unverified"],
    ["one part merged of one", 1, 1, "next", "unverified"],
    ["every part merged and quiet", 3, 3, "quiet", "unverified"],
    ["most parts merged and quiet", 3, 4, "quiet", "unverified"],
    ["one part merged and quiet", 1, 3, "quiet", "unverified"],
    ["no part merged and quiet", 0, 3, "quiet", "dropped"],
    ["no parts at all and quiet", 0, 0, "quiet", "dropped"],
    ["one part still open and not quiet", 2, 3, "next", null],
    ["no part merged and not quiet", 0, 3, "now", null],
    ["no parts at all and not quiet", 0, 0, "later", null],
  ] as const)("%s", (_name, merged, total, section, expected) => {
    expect(suggestedOutcome(card(merged, total, section))).toBe(expected);
  });

  it("suggests nothing for an unmerged initiative with a waiting decision", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(30) })], {
      decisions: [decision({ waitsOnPerson: true })],
    });
    expect(suggestedOutcome(cards[0]!)).toBeNull();
  });

  it("suggests nothing for an unmerged initiative with a running part", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(30), running: 1 })]);
    expect(suggestedOutcome(cards[0]!)).toBeNull();
  });

  it("suggests nothing for an unmerged initiative with recent activity", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(1) })]);
    expect(suggestedOutcome(cards[0]!)).toBeNull();
  });

  it("suggests dropping a quiet unmerged initiative with nothing waiting", () => {
    const cards = boardWith([initiative({ lastLedgerEventAt: ago(30) })]);
    expect(cards[0]?.section).toBe("quiet");
    expect(suggestedOutcome(cards[0]!)).toBe("dropped");
  });

  it("suggests unverified for a built card whose parts are all merged", () => {
    const cards = boardWith([
      initiative({
        parts: [
          { id: "a", title: null, wave: 1, status: "merged", threadIds: [] },
          { id: "b", title: null, wave: 1, status: "merged", threadIds: [] },
        ],
      }),
    ]);
    expect(suggestedOutcome(cards[0]!)).toBe("unverified");
  });
});

describe("ordering", () => {
  it("orders sections now to dropped, then newest activity first with unknown last, then title", () => {
    const cards = boardWith(
      [
        initiative({ slug: "unknown", title: "Zed", lastLedgerEventAt: null }),
        initiative({ slug: "older", title: "Older", lastLedgerEventAt: ago(3) }),
        initiative({ slug: "newer", title: "Newer", lastLedgerEventAt: ago(1) }),
        initiative({ slug: "tie-b", title: "Beta", lastLedgerEventAt: ago(2) }),
        initiative({ slug: "tie-a", title: "Alpha", lastLedgerEventAt: ago(2) }),
        initiative({ slug: "unknown-first", title: "Able", lastLedgerEventAt: null }),
        initiative({ slug: "parked", lastLedgerEventAt: ago(0) }),
        initiative({ slug: "tidy", title: "Tidy", lastLedgerEventAt: ago(30) }),
      ],
      {
        closedInitiatives: [
          closedInitiative({ slug: "dropped", outcome: "dropped" }),
          closedInitiative({ slug: "done" }),
        ],
        board: {
          revision: 1,
          placements: [{ slug: "parked", column: "parked", movedAt: ago(0) }],
          quietAfterDays: 7,
        },
      },
    );
    expect(cards.map((card) => card.slug)).toEqual([
      "newer",
      "tie-a",
      "tie-b",
      "older",
      "unknown-first",
      "unknown",
      "parked",
      "tidy",
      "done",
      "dropped",
    ]);
  });

  describe("waiting decisions", () => {
    const waiting = (id: string, slug: string) =>
      decision({ cardId: PluginCardId.make(id), initiative: slug, waitsOnPerson: true });

    it("puts initiatives with waiting decisions first within a section, most waiting first, then newest", () => {
      const cards = boardWith(
        [
          initiative({ slug: "fresh", title: "Fresh", lastLedgerEventAt: ago(0) }),
          initiative({ slug: "one", title: "One", lastLedgerEventAt: ago(3) }),
          initiative({ slug: "two", title: "Two", lastLedgerEventAt: ago(4) }),
          initiative({ slug: "one-newer", title: "One newer", lastLedgerEventAt: ago(2) }),
        ],
        {
          decisions: [
            waiting("d1", "one"),
            waiting("d2", "two"),
            waiting("d3", "two"),
            waiting("d4", "one-newer"),
          ],
        },
      );
      expect(cards.map((card) => card.slug)).toEqual(["two", "one-newer", "one", "fresh"]);
    });

    it("does not lift a waiting card out of its own section", () => {
      const cards = boardWith(
        [
          initiative({ slug: "later", lastLedgerEventAt: ago(5) }),
          initiative({ slug: "next", lastLedgerEventAt: ago(0) }),
          initiative({ slug: "parked", lastLedgerEventAt: ago(0) }),
        ],
        {
          decisions: [waiting("d1", "later")],
          board: {
            revision: 1,
            placements: [
              { slug: "later", column: "later", movedAt: ago(0) },
              { slug: "parked", column: "parked", movedAt: ago(0) },
            ],
            quietAfterDays: 7,
          },
        },
      );
      expect(cards.map((card) => [card.slug, card.section])).toEqual([
        ["next", "next"],
        ["later", "later"],
        ["parked", "parked"],
      ]);
    });
  });
});
