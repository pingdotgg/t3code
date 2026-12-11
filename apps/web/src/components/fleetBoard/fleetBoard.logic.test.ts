import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import type { Thread } from "../../types";
import {
  buildFleetCards,
  filterFleetCards,
  fleetPullRequestStatus,
  fleetTelemetry,
  layoutFleetCards,
  type FleetBox,
  type FleetCard,
} from "./fleetBoard.logic";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const S1 = EnvironmentId.make("box-s1");
const A2 = EnvironmentId.make("box-a2");
const OFFLINE = EnvironmentId.make("box-offline");
const BOXES: ReadonlyArray<FleetBox> = [
  { environmentId: S1, label: "s1-max", connected: true },
  { environmentId: A2, label: "ms-a2", connected: true },
];
const PROJECT = ProjectId.make("project-hono");
const PROJECTS = [
  {
    environmentId: S1,
    id: PROJECT,
    title: "Hono",
    workspaceRoot: "/code/hono",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/hono",
      locator: {},
      displayName: "acme/hono",
    },
  },
] as unknown as Parameters<typeof buildFleetCards>[0]["projects"];

const minutesAgo = (minutes: number) => DateTime.makeUnsafe(NOW - minutes * 60_000);
const running = { status: "running", activityRunStatus: "running" } as const;

function thread(
  id: string,
  source: Partial<Thread["source"]> = {},
  overrides: Partial<Thread> = {},
): Thread {
  const base = makeThreadFixture({
    environmentId: S1,
    id: ThreadId.make(id),
    title: id,
    projectId: PROJECT,
    ...overrides,
  });
  return { ...base, source: { ...base.source, title: id, updatedAt: minutesAgo(1), ...source } };
}

function pullRequest(
  number: number,
  snapshot: {
    readonly state?: "open" | "merged" | "closed";
    readonly checksState?: "passing" | "failing" | "pending";
    readonly reviewDecision?: "approved" | "changes-requested" | "review-required";
    readonly mergeability?: "conflicting";
    readonly updatedAt?: string | null;
    readonly syncedAt?: string;
  },
  urlSuffix = "",
) {
  return {
    host: "github.com",
    repository: "acme/hono",
    number,
    url: `https://github.com/acme/hono/pull/${number}${urlSuffix}`,
    source: "agent",
    linkedAt: "2026-12-02T10:00:00.000Z",
    stack: null,
    snapshot: {
      state: snapshot.state ?? "open",
      title: `PR ${number}`,
      headBranch: `branch-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: snapshot.updatedAt === undefined ? "2026-12-02T11:00:00.000Z" : snapshot.updatedAt,
      syncedAt: snapshot.syncedAt ?? "2026-12-02T11:00:00.000Z",
      ...snapshot,
    },
  } as unknown as NonNullable<Thread["source"]["pullRequests"]>[number];
}

const cardsOf = (threads: ReadonlyArray<Thread>, includeSnoozed = false) =>
  buildFleetCards({ threads, boxes: BOXES, projects: PROJECTS, nowMs: NOW, includeSnoozed });
const byTitle = (cards: ReadonlyArray<FleetCard>) =>
  Object.fromEntries(cards.map((card) => [card.thread.title, card]));

describe("buildFleetCards", () => {
  it("places each thread at its delivery stage, and each card in exactly one place", () => {
    const cards = byTitle(
      cardsOf([
        thread("coding", running),
        thread("waiting on subagents", { status: "waiting", activityRunStatus: "waiting" }),
        thread("in CI", { pullRequests: [pullRequest(1, { checksState: "pending" })] }),
        thread("ready", { pullRequests: [pullRequest(2, { checksState: "passing" })] }),
        thread("rolling out", { ...running, pullRequests: [pullRequest(3, { state: "merged" })] }),
        thread("shipped", { pullRequests: [pullRequest(4, { state: "merged" })] }),
        thread("quiet"),
        thread("crashed", { status: "failed" }),
      ]),
    );
    expect(
      Object.fromEntries(
        Object.values(cards).map((card) => [card.thread.title, [card.stage, card.column]]),
      ),
    ).toEqual({
      coding: [1, "working"],
      "waiting on subagents": [2, "review"],
      "in CI": [2, "review"],
      ready: [3, "shipping"],
      "rolling out": [4, "shipping"],
      shipped: [5, "done"],
      quiet: [5, "done"],
      crashed: [1, "working"],
    });
    expect(cards.ready).toMatchObject({ projectName: "Hono", repository: "acme/hono" });

    const failed = cardsOf([thread("broken", { status: "failed" }), thread("coding", running)]);
    const layout = layoutFleetCards(failed);
    expect(layout.needsYou.map((card) => card.thread.title)).toEqual(["broken"]);
    expect(layout.columns.working.map((card) => card.thread.title)).toEqual(["coding"]);
    expect(layout.columns.done).toEqual([]);
  });

  it("names a concrete reason for every thread that needs the user", () => {
    const request = (kind: string) =>
      ({
        id: `request:${kind}`,
        kind,
        createdAt: minutesAgo(1),
      }) as unknown as Thread["source"]["pendingRuntimeRequest"];
    const cards = byTitle(
      cardsOf([
        thread("approval", { ...running, pendingRuntimeRequest: request("command") }),
        thread("question", { ...running, pendingRuntimeRequest: request("user_input") }),
        thread("sign in", { ...running, pendingRuntimeRequest: request("auth_refresh") }),
        thread("subagent asks", running, { pendingSubagentRequest: "user_input" }),
        thread("guests", {}, { pendingGuestMessageCount: 2 }),
        thread("frozen", { ...running, updatedAt: minutesAgo(102) }),
        thread("long and chatty", {
          ...running,
          latestRunStartedAt: minutesAgo(5 * 60),
          updatedAt: minutesAgo(2),
        }),
        thread("lead", { status: "waiting", activityRunStatus: "waiting" }),
        thread(
          "stuck helper",
          { ...running, updatedAt: minutesAgo(40) },
          {
            lineage: {
              rootThreadId: ThreadId.make("lead"),
              parentThreadId: ThreadId.make("lead"),
              relationshipToParent: "subagent",
            },
          },
        ),
        thread("broken", { status: "failed" }),
        thread("red PR", { pullRequests: [pullRequest(5, { checksState: "failing" })] }),
        thread("conflicted PR", {
          pullRequests: [pullRequest(6, { mergeability: "conflicting" })],
        }),
        thread("fixing CI", {
          ...running,
          pullRequests: [pullRequest(7, { checksState: "failing" })],
        }),
      ]),
    );
    expect(
      Object.fromEntries(Object.values(cards).map((card) => [card.thread.title, card.attention])),
    ).toEqual({
      approval: ["approval"],
      question: ["question"],
      "sign in": ["sign_in"],
      "subagent asks": ["question"],
      guests: ["guest_request"],
      frozen: ["hanging"],
      "long and chatty": [],
      lead: ["hanging_child"],
      broken: ["failed"],
      "red PR": ["pr_failing"],
      "conflicted PR": ["pr_conflicting"],
      // The agent is still on it; a red PR there is its to fix.
      "fixing CI": [],
    });
    expect(cards.lead!.children).toEqual([
      expect.objectContaining({ stalled: true, silentMs: 40 * 60_000, state: "working" }),
    ]);
    expect(cards.frozen!.digest.silentMs).toBe(102 * 60_000);
  });

  it("shows listed, unsettled top-level threads (including forks), and snoozed ones only when asked", () => {
    const snoozed = thread("snoozed", {}, { snoozedUntil: "2026-12-03T00:00:00.000Z" });
    const threads = [
      thread("shown"),
      thread(
        "forked",
        {},
        {
          lineage: {
            rootThreadId: ThreadId.make("shown"),
            parentThreadId: ThreadId.make("shown"),
            relationshipToParent: "fork",
          },
        },
      ),
      snoozed,
      thread("settled", {}, { settledOverride: "settled" }),
      thread("settled-at-only", {}, { settledAt: "2026-12-01T00:00:00.000Z" }),
      thread("archived", {}, { archivedAt: "2026-12-01T00:00:00.000Z" }),
      thread("deleted", {}, { deletedAt: "2026-12-01T00:00:00.000Z" }),
      thread("home:default"),
      thread(
        "side chat",
        {},
        {
          lineage: {
            rootThreadId: ThreadId.make("shown"),
            parentThreadId: null,
            relationshipToParent: null,
            sideChat: true,
          },
        },
      ),
      thread(
        "delegated",
        {},
        {
          delegatedFrom: {
            environmentId: A2,
            threadId: ThreadId.make("x"),
          } as Thread["delegatedFrom"],
        },
      ),
    ];
    const shown = cardsOf(threads);
    expect(shown.map((card) => card.thread.title).toSorted()).toEqual(["forked", "shown"]);
    // A fork is its own top-level thread, never attached as a subagent of the source thread.
    expect(byTitle(shown).shown!.children).toEqual([]);
    expect(
      cardsOf(threads, true)
        .map((card) => card.thread.title)
        .toSorted(),
    ).toEqual(["forked", "shown", "snoozed"]);
  });

  it("attaches remote delegated subagents to their lead, ignores archived subagents, and adjusts for box clock skew", () => {
    const cards = byTitle(
      buildFleetCards({
        threads: [
          thread("lead", { status: "waiting", activityRunStatus: "waiting" }),
          thread(
            "remote stuck",
            { ...running, updatedAt: minutesAgo(45) },
            {
              environmentId: A2,
              delegatedFrom: {
                environmentId: S1,
                threadId: ThreadId.make("lead"),
                title: "lead",
              } as Thread["delegatedFrom"],
            },
          ),
          thread(
            "archived helper",
            { ...running, updatedAt: minutesAgo(90) },
            {
              archivedAt: "2026-12-02T10:00:00.000Z",
              lineage: {
                rootThreadId: ThreadId.make("lead"),
                parentThreadId: ThreadId.make("lead"),
                relationshipToParent: "subagent",
              },
            },
          ),
        ],
        boxes: BOXES,
        projects: PROJECTS,
        nowMs: NOW,
        includeSnoozed: false,
      }),
    );
    expect(Object.keys(cards)).toEqual(["lead"]);
    expect(cards.lead!.attention).toEqual(["hanging_child"]);
    expect(cards.lead!.children.map((child) => child.thread.title)).toEqual(["remote stuck"]);

    // When ms-a2's clock lags client clock by 40m, a 45m client delta is only 5m of silence there.
    const skewed = byTitle(
      buildFleetCards({
        threads: [
          thread("lead", { status: "waiting", activityRunStatus: "waiting" }),
          thread(
            "remote active",
            { ...running, updatedAt: minutesAgo(45) },
            {
              environmentId: A2,
              delegatedFrom: {
                environmentId: S1,
                threadId: ThreadId.make("lead"),
                title: "lead",
              } as Thread["delegatedFrom"],
            },
          ),
        ],
        boxes: BOXES,
        projects: PROJECTS,
        nowMs: NOW,
        clockMs: (envId) => (envId === A2 ? NOW - 40 * 60_000 : NOW),
        includeSnoozed: false,
      }),
    );
    expect(skewed.lead!.attention).toEqual([]);
    expect(skewed.lead!.children[0]).toMatchObject({ stalled: false, silentMs: 5 * 60_000 });
  });

  it("counts and classifies every open pull request past the digest cap of five", () => {
    const prs = [
      ...[1, 2, 3, 4, 5, 6].map((number) => pullRequest(number, { checksState: "passing" })),
      pullRequest(7, { checksState: "failing" }),
    ];
    const [card] = cardsOf([thread("big stack", { pullRequests: prs })]);
    expect(card!.pullRequests).toHaveLength(7);
    expect(card!.openPullRequests).toHaveLength(7);
    // PR #7 is failing, so the stack is still verifying (stage 2) and needs attention.
    expect(card!.stage).toBe(2);
    expect(card!.attention).toEqual(["pr_failing"]);
    expect(fleetTelemetry([card!], BOXES).pullRequests).toEqual({
      open: 7,
      passing: 6,
      failing: 1,
      pending: 0,
      conflicting: 0,
      red: 1,
    });
  });

  it("rolls up nested silent grandchildren, flags needsUserAction waits, holds review-required PRs, and never flags disconnected boxes as hanging", () => {
    const cards = byTitle(
      buildFleetCards({
        threads: [
          thread("lead", { status: "waiting", activityRunStatus: "waiting" }),
          thread(
            "middle",
            { status: "waiting", activityRunStatus: "waiting", updatedAt: minutesAgo(1) },
            {
              lineage: {
                rootThreadId: ThreadId.make("lead"),
                parentThreadId: ThreadId.make("lead"),
                relationshipToParent: "subagent",
              },
            },
          ),
          thread(
            "deep hang",
            { ...running, updatedAt: minutesAgo(45) },
            {
              lineage: {
                rootThreadId: ThreadId.make("lead"),
                parentThreadId: ThreadId.make("middle"),
                relationshipToParent: "subagent",
              },
            },
          ),
          thread("login wait", {
            status: "completed",
            pendingBackgroundTasks: [
              {
                taskId: "oauth",
                kind: "command",
                description: "Sign in",
                awaited: true,
                needsUserAction: true,
              },
            ],
          }),
          thread("needs review", {
            pullRequests: [
              pullRequest(20, { checksState: "passing", reviewDecision: "review-required" }),
            ],
          }),
          thread(
            "offline worker",
            { ...running, updatedAt: minutesAgo(90) },
            { environmentId: OFFLINE },
          ),
        ],
        boxes: [...BOXES, { environmentId: OFFLINE, label: "mac-offline", connected: false }],
        projects: PROJECTS,
        nowMs: NOW,
        includeSnoozed: false,
      }),
    );

    expect(cards.lead!.attention).toEqual(["hanging_child"]);
    expect(cards.lead!.children.map((child) => child.thread.title)).toEqual([
      "deep hang",
      "middle",
    ]);
    expect(cards.lead!.children[0]).toMatchObject({ stalled: true, silentMs: 45 * 60_000 });

    expect(cards["login wait"]!.digest.state).toBe("needs_you");
    expect(cards["login wait"]!.attention).toEqual(["question"]);

    expect(cards["needs review"]!.stage).toBe(2);
    expect(fleetPullRequestStatus(cards["needs review"]!.openPullRequests[0]!)).toBe("open");

    // Offline box cached shell cannot prove silence: stays working, not hanging.
    expect(cards["offline worker"]!.digest).toMatchObject({
      state: "working",
      silentMs: null,
      stalled: false,
    });
    expect(cards["offline worker"]!.attention).toEqual([]);
  });
});

describe("filterFleetCards and fleetTelemetry", () => {
  const cards = cardsOf([
    thread("Fix the importer", {
      ...running,
      brief: { goal: "Ship the CSV importer", next: null, updatedAt: "2026-12-02T11:59:00.000Z" },
      pullRequests: [pullRequest(8, { checksState: "passing" })],
    }),
    thread("Frozen deploy", { ...running, updatedAt: minutesAgo(45) }, { environmentId: A2 }),
    thread("Docs", { status: "waiting", activityRunStatus: "waiting" }, { environmentId: A2 }),
    thread("Quiet", {
      pullRequests: [pullRequest(9, { checksState: "failing", mergeability: "conflicting" })],
    }),
  ]);
  const titles = (shown: ReadonlyArray<FleetCard>) =>
    shown.map((card) => card.thread.title).toSorted();

  it("filters by box, hanging, open PRs and Needs you, and searches goal, project, repo and box", () => {
    expect(titles(filterFleetCards(cards, { kind: "box", environmentId: A2 }, ""))).toEqual([
      "Docs",
      "Frozen deploy",
    ]);
    expect(titles(filterFleetCards(cards, { kind: "hanging" }, ""))).toEqual(["Frozen deploy"]);
    expect(titles(filterFleetCards(cards, { kind: "open_prs" }, ""))).toEqual([
      "Fix the importer",
      "Quiet",
    ]);
    expect(titles(filterFleetCards(cards, { kind: "needs_you" }, ""))).toEqual([
      "Frozen deploy",
      "Quiet",
    ]);
    expect(titles(filterFleetCards(cards, { kind: "all" }, "csv IMPORTER"))).toEqual([
      "Fix the importer",
    ]);
    expect(titles(filterFleetCards(cards, { kind: "all" }, "ms-a2"))).toEqual([
      "Docs",
      "Frozen deploy",
    ]);
    // The project lives on s1-max only.
    expect(titles(filterFleetCards(cards, { kind: "all" }, "acme/hono"))).toEqual([
      "Fix the importer",
      "Quiet",
    ]);
  });

  it("counts each box and deduplicates pull requests and red totals across the fleet", () => {
    const sharedPr = pullRequest(
      9,
      { checksState: "failing", mergeability: "conflicting" },
      "/files",
    );
    const withDuplicate = [
      ...cards,
      ...cardsOf([thread("Also linked #9", { pullRequests: [sharedPr] })]),
    ];
    expect(fleetTelemetry(withDuplicate, BOXES)).toEqual({
      boxes: [
        { box: BOXES[0], threads: 3, active: 1, hanging: 0 },
        { box: BOXES[1], threads: 2, active: 2, hanging: 1 },
      ],
      working: 2,
      waiting: 1,
      hanging: 1,
      needsYou: 3,
      pullRequests: { open: 2, passing: 1, failing: 1, pending: 0, conflicting: 1, red: 1 },
    });
  });

  it("picks the freshest PR snapshot across threads, including merged copies and /files URLs", () => {
    const stalePassing = pullRequest(30, {
      state: "open",
      checksState: "passing",
      updatedAt: "2026-12-02T11:45:00.000Z",
      syncedAt: "2026-12-02T11:45:00.000Z",
    });
    const freshFailing = pullRequest(
      30,
      {
        state: "open",
        checksState: "failing",
        mergeability: "conflicting",
        updatedAt: "2026-12-02T11:58:00.000Z",
        syncedAt: "2026-12-02T11:58:00.000Z",
      },
      "/files",
    );
    const staleOpen = pullRequest(31, {
      state: "open",
      checksState: "failing",
      updatedAt: "2026-12-02T11:40:00.000Z",
      syncedAt: "2026-12-02T11:40:00.000Z",
    });
    const freshMerged = pullRequest(31, {
      state: "merged",
      updatedAt: "2026-12-02T11:59:00.000Z",
      syncedAt: "2026-12-02T11:59:00.000Z",
    });
    const skewedCards = cardsOf([
      thread(
        "More recently active thread with stale snapshots",
        { pullRequests: [stalePassing, staleOpen] },
        { updatedAt: "2026-12-02T11:59:30.000Z" },
      ),
      thread(
        "Older thread with fresher snapshots",
        { pullRequests: [freshFailing, freshMerged] },
        { updatedAt: "2026-12-02T11:50:00.000Z" },
      ),
    ]);
    expect(fleetTelemetry(skewedCards, BOXES).pullRequests).toEqual({
      open: 1,
      passing: 0,
      failing: 1,
      pending: 0,
      conflicting: 1,
      red: 1,
    });
  });

  it("normalizes box-local syncedAt clocks so a fast box's stale snapshot never overrides a newer merge or CI failure", () => {
    // Box S1 runs 40m fast (clock = 12:40 at 12:00 UTC), so a 11:45 UTC sync stamps syncedAt = 12:25.
    const fastBoxStaleFail = pullRequest(40, {
      state: "open",
      checksState: "failing",
      mergeability: "conflicting",
      updatedAt: "2026-12-02T11:45:00.000Z",
      syncedAt: "2026-12-02T12:25:00.000Z",
    });
    const alignedBoxMerged = pullRequest(40, {
      state: "merged",
      updatedAt: "2026-12-02T11:58:00.000Z",
      syncedAt: "2026-12-02T11:58:00.000Z",
    });
    // Same forge updatedAt (CI check flipped without editing the PR): normalized syncedAt decides.
    const fastBoxStalePassing = pullRequest(41, {
      state: "open",
      checksState: "passing",
      updatedAt: "2026-12-02T11:40:00.000Z",
      syncedAt: "2026-12-02T12:25:00.000Z",
    });
    const alignedBoxFreshFailing = pullRequest(41, {
      state: "open",
      checksState: "failing",
      updatedAt: "2026-12-02T11:40:00.000Z",
      syncedAt: "2026-12-02T11:58:00.000Z",
    });
    const cardsWithSkew = buildFleetCards({
      threads: [
        thread("Fast box stale", { pullRequests: [fastBoxStaleFail, fastBoxStalePassing] }),
        thread(
          "Aligned box fresh",
          { pullRequests: [alignedBoxMerged, alignedBoxFreshFailing] },
          { environmentId: A2 },
        ),
      ],
      boxes: BOXES,
      projects: PROJECTS,
      nowMs: NOW,
      clockMs: (envId) => (envId === S1 ? NOW + 40 * 60_000 : NOW),
      includeSnoozed: false,
    });
    expect(fleetTelemetry(cardsWithSkew, BOXES).pullRequests).toEqual({
      open: 1,
      passing: 0,
      failing: 1,
      pending: 0,
      conflicting: 0,
      red: 1,
    });
  });

  it("produces identical PR totals across every card permutation even when one snapshot has a null forge updatedAt", () => {
    const a = thread("A", {
      pullRequests: [
        pullRequest(50, {
          state: "merged",
          updatedAt: "2026-12-02T11:55:00.000Z",
          syncedAt: "2026-12-02T11:56:00.000Z",
        }),
      ],
    });
    const b = thread("B", {
      pullRequests: [
        pullRequest(50, {
          state: "open",
          checksState: "failing",
          updatedAt: null,
          syncedAt: "2026-12-02T11:57:00.000Z",
        }),
      ],
    });
    const c = thread("C", {
      pullRequests: [
        pullRequest(50, {
          state: "open",
          checksState: "passing",
          updatedAt: "2026-12-02T11:52:00.000Z",
          syncedAt: "2026-12-02T11:58:00.000Z",
        }),
      ],
    });
    const permutations: ReadonlyArray<ReadonlyArray<Thread>> = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ];
    for (const order of permutations) {
      const ordered = order.map((item, index) => ({
        ...item,
        updatedAt: `2026-12-02T11:59:0${index}.000Z`,
      }));
      expect(fleetTelemetry(cardsOf(ordered), BOXES).pullRequests).toEqual({
        open: 0,
        passing: 0,
        failing: 0,
        pending: 0,
        conflicting: 0,
        red: 0,
      });
    }
  });
});
