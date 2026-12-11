import {
  EnvironmentId,
  PluginCardId,
  ThreadId,
  type PluginBoardCard,
  type PluginBoardState,
  type PluginClosedInitiative,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBoardCards,
  buildBoardLanes,
  initiativeActivityAt,
  matchesProjectRoot,
  offBoardInitiatives,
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

const emptyLanes = { parked: [], later: [], next: [], now: [], done: [] };

function placement(slug: string, overrides: Partial<PluginBoardCard> = {}): PluginBoardCard {
  return {
    slug,
    lane: "next",
    index: 0,
    movedAt: ago(0),
    movedItselfFrom: null,
    returnTo: null,
    closedAt: null,
    outcome: null,
    ...overrides,
  };
}

function board(...cards: PluginBoardCard[]): PluginBoardState {
  return { revision: 0, placements: [], quietAfterDays: null, cards };
}

describe("buildBoardLanes", () => {
  it("shows all five lanes in display order and uses saved lane membership for every card", () => {
    const lanes = buildBoardLanes(
      [
        environment(
          state({
            initiatives: [
              initiative({ slug: "now" }),
              initiative({ slug: "next", lastLedgerEventAt: ago(90) }),
              initiative({ slug: "later" }),
              initiative({ slug: "parked" }),
              initiative({ slug: "unplaced" }),
            ],
            closedInitiatives: [
              closedInitiative({ slug: "closed", closedAt: ago(30) }),
              closedInitiative({ slug: "dropped", outcome: "dropped" }),
              closedInitiative({ slug: "closed-off-board" }),
            ],
            board: board(
              placement("now", { lane: "now" }),
              placement("closed", { lane: "done", closedAt: ago(30), outcome: "verified" }),
              placement("dropped", {
                lane: "done",
                index: 1,
                closedAt: ago(1),
                outcome: "dropped",
              }),
              placement("next"),
              placement("later", { lane: "later" }),
              placement("parked", { lane: "parked" }),
              placement("absent", { lane: "next", index: 1 }),
            ),
          }),
        ),
      ],
      noFilters,
    );

    expect(Object.keys(lanes)).toStrictEqual(["parked", "later", "next", "now", "done"]);
    expect(Object.values(lanes).map((cards) => cards.map(({ slug }) => slug))).toStrictEqual([
      ["parked"],
      ["later"],
      ["next"],
      ["now"],
      ["closed", "dropped"],
    ]);
    expect(lanes.next[0]).toMatchObject({ lane: "next", activityAt: 1788264000000 });
  });

  it("sorts by saved index before activity, decisions or title and breaks ties by environment input order", () => {
    const first = environment(
      state({
        initiatives: [initiative({ slug: "shared" }), initiative({ slug: "last", title: "AAA" })],
        decisions: [decision({ initiative: "last", waitsOnPerson: true })],
        board: board(placement("last", { index: 2 }), placement("shared")),
      }),
      { environmentId: beta, label: "Beta" },
    );
    const second = environment(
      state({
        initiatives: [initiative({ slug: "middle" }), initiative({ slug: "shared" })],
        board: board(placement("middle", { index: 1 }), placement("shared")),
      }),
    );

    const order = (environments: BoardEnvironmentInput[]) =>
      buildBoardLanes(environments, noFilters).next.map(({ environmentId, slug, index }) => [
        environmentId,
        slug,
        index,
      ]);
    expect(order([first, second])).toStrictEqual([
      [beta, "shared", 0],
      [alpha, "shared", 0],
      [alpha, "middle", 1],
      [beta, "last", 2],
    ]);
    expect(order([second, first])).toStrictEqual([
      [alpha, "shared", 0],
      [beta, "shared", 0],
      [alpha, "middle", 1],
      [beta, "last", 2],
    ]);
  });

  it.each([
    ["no environments", []],
    ["a loading snapshot", [environment(null)]],
    ["no board field", [environment(omit(state({ initiatives: [initiative()] }), "board"))]],
    [
      "legacy placements only",
      [
        environment(
          state({
            initiatives: [initiative()],
            board: {
              revision: 0,
              quietAfterDays: 7,
              placements: [{ slug: "checkout", column: "now", movedAt: ago(0) }],
            },
          }),
        ),
      ],
    ],
    ["empty membership", [environment(state({ initiatives: [initiative()], board: board() }))]],
  ] as const)("returns empty lanes for %s", (_name, environments) => {
    expect(buildBoardLanes(environments, noFilters)).toStrictEqual(emptyLanes);
  });

  it("retains an offline snapshot and projects saved placement and live card details", () => {
    const live = state({
      initiatives: [
        initiative({
          title: null,
          lastLedgerEventAt: "malformed",
          orchestratorThreadId: orchestrator,
          parts: [
            { id: "a", title: null, wave: 1, status: "merged", threadIds: [] },
            { id: "b", title: null, wave: 1, status: "gate-fail", threadIds: [partThread] },
            { id: "c", title: null, wave: 1, status: "planned", threadIds: [] },
          ],
          checkout: "/acme/worktrees/checkout",
          repoRoots: ["/acme"],
          spend: { usd: 61, state: "estimated" },
        }),
      ],
      board: board(placement("checkout", { lane: "now", index: 3, movedItselfFrom: "later" })),
    });
    const env = environment(live, {
      online: false,
      label: "Retained machine",
      memberActivity: new Map([[partThread, "1970-01-01T00:00:00.000Z"]]),
    });

    expect(buildBoardLanes([env], noFilters).now).toMatchObject([
      {
        environmentId: alpha,
        environmentLabel: "Retained machine",
        online: false,
        slug: "checkout",
        title: "checkout",
        lane: "now",
        index: 3,
        movedItselfFrom: "later",
        orchestratorThreadId: orchestrator,
        merged: 1,
        total: 3,
        activityAt: 0,
        closedAt: null,
        outcome: null,
        run: null,
        waitingDecisions: 0,
        checkout: "/acme/worktrees/checkout",
        repoRoots: ["/acme"],
        initiativeSpendUsd: 61,
        agentsRunning: [],
      },
    ]);
    expect(buildBoardLanes([{ ...env, online: true }], noFilters).now[0]?.online).toBe(true);
  });

  it("carries the running agents of an open initiative, and none when the server sent none or it is closed", () => {
    const running = [
      { engine: "claude", model: "opus", role: "driver", part: null },
      { engine: "codex", model: "gpt-6.2-sol", role: "reviewer", part: "p1" },
    ] as const;
    const lanes = buildBoardLanes(
      [
        environment(
          state({
            initiatives: [
              initiative({ slug: "busy", agents: { running, soFar: null } }),
              initiative({ slug: "silent" }),
              initiative({ slug: "idle", agents: { running: [], soFar: null } }),
              initiative({ slug: "finished", closed: true, agents: { running, soFar: null } }),
            ],
            closedInitiatives: [closedInitiative({ slug: "finished" })],
            board: board(
              placement("busy", { lane: "now" }),
              placement("silent", { lane: "now", index: 1 }),
              placement("idle", { lane: "now", index: 2 }),
              placement("finished", { lane: "done", closedAt: ago(1), outcome: "verified" }),
            ),
          }),
        ),
      ],
      noFilters,
    );
    expect(lanes.now.map(({ slug, agentsRunning }) => [slug, agentsRunning])).toStrictEqual([
      ["busy", running],
      ["silent", []],
      ["idle", []],
    ]);
    expect(lanes.done[0]?.agentsRunning).toStrictEqual([]);
  });

  it("uses saved closure metadata for Done and the closed summary for card details", () => {
    const lanes = buildBoardLanes(
      [
        environment(
          state({
            closedInitiatives: [
              closedInitiative({
                title: "Billing cleanup",
                closedAt: ago(2),
                outcome: "verified",
                repoRoots: ["/acme/billing"],
              }),
            ],
            board: board(
              placement("billing", {
                lane: "done",
                closedAt: ago(1),
                outcome: "dropped",
                movedItselfFrom: "now",
              }),
            ),
          }),
        ),
      ],
      noFilters,
    );

    expect(lanes.done).toMatchObject([
      {
        title: "Billing cleanup",
        lane: "done",
        closedAt: 1795953600000,
        outcome: "dropped",
        movedItselfFrom: "now",
        repoRoots: ["/acme/billing"],
        checkout: null,
        merged: 0,
        total: 0,
      },
    ]);
  });

  it.each([
    ["honors an explicit wait", { waitsOnPerson: true }, 1],
    [
      "honors explicit false over legacy conditions",
      { waitsOnPerson: false, needsPerson: true, applyAfter: null },
      0,
    ],
    ["counts a legacy person request", { needsPerson: true }, 1],
    ["counts a legacy decision without a timer", { applyAfter: null }, 1],
    ["ignores a legacy timed default", {}, 0],
    [
      "ignores decisions for another initiative",
      { initiative: "elsewhere", waitsOnPerson: true },
      0,
    ],
    ["ignores decisions without an initiative", { initiative: null, waitsOnPerson: true }, 0],
  ] satisfies Array<[string, Partial<PluginLiveDecision>, number]>)(
    "%s",
    (_name, pending, count) => {
      const lanes = buildBoardLanes(
        [
          environment(
            state({
              initiatives: [initiative()],
              decisions: [decision(pending)],
              board: board(placement("checkout")),
            }),
          ),
        ],
        noFilters,
      );
      expect(lanes.next[0]?.waitingDecisions).toBe(count);
    },
  );

  it("counts multiple waiting decisions without mixing equal slugs across machines", () => {
    const live = state({
      initiatives: [initiative()],
      decisions: [
        decision({ waitsOnPerson: true }),
        decision({
          decisionId: "two",
          cardId: PluginCardId.make("dispatch.decision:two"),
          applyAfter: null,
        }),
      ],
      board: board(placement("checkout")),
    });
    const lanes = buildBoardLanes(
      [environment(live), environment({ ...live, decisions: [] }, { environmentId: beta })],
      noFilters,
    );
    expect(lanes.next.map(({ waitingDecisions }) => waitingDecisions)).toStrictEqual([2, 0]);
  });

  it("combines environment and project filters for both open and closed cards", () => {
    const live = state({
      initiatives: [
        initiative({ repoRoots: ["/acme/web/sub"] }),
        initiative({ slug: "sibling", repoRoots: ["/acme/website"] }),
        initiative({ slug: "unknown" }),
      ],
      closedInitiatives: [closedInitiative({ repoRoots: ["/acme/web"] })],
      board: board(
        placement("checkout"),
        placement("sibling", { index: 1 }),
        placement("unknown", { index: 2 }),
        placement("billing", { lane: "done", closedAt: ago(1), outcome: "verified" }),
      ),
    });
    const environments = [environment(live), environment(live, { environmentId: beta })];
    const identities = (filters: BoardFilters) =>
      Object.values(buildBoardLanes(environments, filters))
        .flat()
        .map(({ environmentId, slug }) => [environmentId, slug]);

    expect(identities({ environmentId: beta, projectRoot: null })).toStrictEqual([
      [beta, "checkout"],
      [beta, "sibling"],
      [beta, "unknown"],
      [beta, "billing"],
    ]);
    expect(identities({ environmentId: null, projectRoot: "/acme/web" })).toStrictEqual([
      [alpha, "checkout"],
      [beta, "checkout"],
      [alpha, "billing"],
      [beta, "billing"],
    ]);
    expect(identities({ environmentId: beta, projectRoot: "/acme/web" })).toStrictEqual([
      [beta, "checkout"],
      [beta, "billing"],
    ]);
  });
});

describe("buildBoardCards", () => {
  function cardsFor(
    overrides: Partial<PluginLiveState>,
    env: Partial<BoardEnvironmentInput> = {},
    filters: BoardFilters = noFilters,
  ) {
    return buildBoardCards([environment(state(overrides), env)], filters, NOW);
  }

  const placed = board(placement("checkout"));

  it("counts merged and failing parts and takes the pair from the matching run", () => {
    const run = {
      slug: "checkout",
      state: "degraded",
      flags: [
        { kind: "heartbeat-late", raw: "heartbeat-late-12m" },
        { kind: "other", raw: "pair-degraded-driver-gone" },
      ],
    } as unknown as PluginRun;
    const other = { slug: "billing", state: "running", flags: [] } as unknown as PluginRun;
    const cards = cardsFor({
      initiatives: [
        initiative({
          running: 1,
          parts: [
            { id: "a", title: null, wave: 1, status: "merged", threadIds: [] },
            { id: "b", title: null, wave: 1, status: "merged", threadIds: [] },
            { id: "c", title: null, wave: 1, status: "gate-fail", threadIds: [] },
            { id: "d", title: null, wave: 2, status: "mr-open", threadIds: [] },
          ],
          checkout: "/work/checkout",
          repoRoots: ["/work/checkout"],
        }),
      ],
      decisions: [decision({ waitsOnPerson: true })],
      runs: [other, run],
      board: placed,
    });

    expect(cards).toMatchObject([
      {
        section: "next",
        column: "next",
        activityAt: ago(1),
        partsMerged: 2,
        partsTotal: 4,
        partsFailing: 1,
        waitingDecisions: 1,
        running: 1,
        pairState: "degraded",
        pairFlags: ["heartbeat-late-12m", "pair-degraded-driver-gone"],
        checkout: "/work/checkout",
        repoRoots: ["/work/checkout"],
        closed: null,
        interactive: true,
      },
    ]);
  });

  it("has no pair, no failing parts and the slug as title when nothing says otherwise", () => {
    const cards = cardsFor({
      initiatives: [initiative({ title: null, lastLedgerEventAt: null })],
      board: placed,
    });
    expect(cards).toMatchObject([
      { title: "checkout", activityAt: null, partsFailing: 0, pairState: null, pairFlags: [] },
    ]);
  });

  it("keeps the matching pair of an offline card, which is not interactive", () => {
    const run = { slug: "checkout", state: "running", flags: [] } as unknown as PluginRun;
    const cards = cardsFor(
      { initiatives: [initiative()], runs: [run], board: placed },
      { online: false },
    );
    expect(cards).toMatchObject([{ interactive: false, pairState: "running" }]);
  });

  it("carries the closed record of a Done card and follows the machine being online", () => {
    const overrides: Partial<PluginLiveState> = {
      closedInitiatives: [
        closedInitiative({ outcome: "dropped", note: "Superseded", repoRoots: ["/acme"] }),
      ],
      board: board(placement("billing", { lane: "done", closedAt: ago(1), outcome: "dropped" })),
    };

    expect(cardsFor(overrides)).toMatchObject([
      {
        section: "done",
        column: null,
        activityAt: ago(1),
        partsMerged: 0,
        partsTotal: 0,
        partsFailing: 0,
        running: 0,
        pairState: null,
        interactive: true,
        closed: {
          slug: "billing",
          title: "Billing cleanup",
          outcome: "dropped",
          closedAt: ago(1),
          note: "Superseded",
          repoRoots: ["/acme"],
        },
      },
    ]);
    expect(cardsFor(overrides, { online: false })[0]?.interactive).toBe(false);
  });

  it("treats a card outside Done as open although a closed record exists", () => {
    const cards = cardsFor({
      initiatives: [initiative({ slug: "billing" })],
      closedInitiatives: [closedInitiative()],
      board: board(placement("billing")),
    });
    expect(cards).toMatchObject([{ section: "next", closed: null }]);
  });

  it("lists lanes in display order, each in stored order, leaving out initiatives off the board", () => {
    const cards = cardsFor({
      initiatives: [
        initiative({ slug: "second", lastLedgerEventAt: ago(0) }),
        initiative({ slug: "first", lastLedgerEventAt: ago(5) }),
        initiative({ slug: "parked" }),
        initiative({ slug: "unplaced" }),
      ],
      board: board(
        placement("second", { index: 1 }),
        placement("first"),
        placement("parked", { lane: "parked" }),
      ),
    });
    expect(cards.map(({ slug, section, column }) => [slug, section, column])).toStrictEqual([
      ["parked", "parked", "parked"],
      ["first", "next", "next"],
      ["second", "next", "next"],
    ]);
  });

  it("keys cards by environment and slug so equal slugs in two environments stay apart", () => {
    const live = state({ initiatives: [initiative()], board: placed });
    const cards = buildBoardCards(
      [environment(live), environment(live, { environmentId: beta })],
      noFilters,
      NOW,
    );
    expect(cards.map(({ key }) => key)).toStrictEqual(["alpha:checkout", "beta:checkout"]);
  });

  it("applies the environment and project filters", () => {
    const live = { initiatives: [initiative({ repoRoots: ["/a/b/app"] })], board: placed };
    expect(cardsFor(live, {}, { environmentId: null, projectRoot: "/a/b" })).toHaveLength(1);
    expect(cardsFor(live, {}, { environmentId: null, projectRoot: "/a/bc" })).toStrictEqual([]);
    expect(cardsFor(live, {}, { environmentId: beta, projectRoot: null })).toStrictEqual([]);
  });

  it("skips an environment with no live state yet", () => {
    expect(buildBoardCards([environment(null)], noFilters, NOW)).toStrictEqual([]);
  });

  it.each([
    ["suggests unverified when every part is merged", "merged", "unverified"],
    ["suggests nothing while a part is unmerged", "running", null],
  ] as const)("%s", (_name, status, expected) => {
    const cards = cardsFor({
      initiatives: [
        initiative({
          parts: [
            { id: "a", title: null, wave: 1, status: "merged", threadIds: [] },
            { id: "b", title: null, wave: 1, status, threadIds: [] },
          ],
        }),
      ],
      board: placed,
    });
    expect(suggestedOutcome(cards[0]!)).toBe(expected);
  });
});

describe("offBoardInitiatives", () => {
  it("lists only open nonmembers across all environments, newest known activity first", () => {
    const cards = offBoardInitiatives([
      environment(
        state({
          initiatives: [
            initiative({ slug: "old", lastLedgerEventAt: ago(6) }),
            initiative({ slug: "unknown", lastLedgerEventAt: "malformed" }),
            initiative({ slug: "member" }),
            initiative({ slug: "retired", closed: true }),
          ],
          closedInitiatives: [closedInitiative()],
          board: board(placement("member"), placement("missing")),
        }),
      ),
      environment(
        state({
          initiatives: [
            initiative({ slug: "old", lastLedgerEventAt: ago(1) }),
            initiative({
              slug: "newest",
              title: null,
              lastLedgerEventAt: ago(4),
              orchestratorThreadId: orchestrator,
            }),
          ],
          board: board(),
        }),
        {
          environmentId: beta,
          label: "Beta",
          online: false,
          memberActivity: new Map([[orchestrator, ago(0)]]),
        },
      ),
      environment(null, { environmentId: EnvironmentId.make("loading") }),
    ]);
    expect(
      cards.map(({ environmentId, slug, online }) => [environmentId, slug, online]),
    ).toStrictEqual([
      [beta, "newest", false],
      [beta, "old", false],
      [alpha, "old", true],
      [alpha, "unknown", true],
    ]);
    expect(cards[0]).toMatchObject({
      title: "newest",
      lane: "next",
      index: 0,
      environmentLabel: "Beta",
      activityAt: 1796040000000,
    });
    expect(cards[3]?.activityAt).toBeNull();
  });

  it("offers a reopened initiative that still has a closed record", () => {
    const cards = offBoardInitiatives([
      environment(
        state({
          initiatives: [initiative({ slug: "billing" })],
          closedInitiatives: [closedInitiative()],
          board: board(),
        }),
      ),
    ]);
    expect(cards.map(({ slug }) => slug)).toStrictEqual(["billing"]);
  });

  it.each([
    ["no board", omit(state({ initiatives: [initiative()] }), "board")],
    ["a board without cards", state({ initiatives: [initiative()] })],
  ])("offers nothing from a server that sends %s", (_name, older) => {
    expect(offBoardInitiatives([environment(older)])).toStrictEqual([]);
  });

  it("returns no candidates with no snapshots", () => {
    expect(offBoardInitiatives([])).toStrictEqual([]);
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

  it.each([
    [3, 3, "unverified"],
    [1, 1, "unverified"],
    [2, 3, null],
    [0, 3, null],
    [0, 0, null],
  ] as const)("suggests for a lane card with %s of %s merged: %s", (merged, total, expected) => {
    expect(suggestedOutcome({ merged, total })).toBe(expected);
  });
});
