import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { type PluginRun, type PluginRunFlag, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { decodePairStatus, type PairRecord, type PairRole } from "./pairStatus.ts";
import {
  type BuildPluginRunInput,
  buildPluginRun,
  roleSessions,
  runAttentionTransitions,
} from "./runState.ts";

const threadOf = (sessionId: string) => ThreadId.make(`thread-${sessionId}`);

const role = (overrides: Partial<PairRole> = {}): PairRole => ({
  sessionId: "session-current",
  paneId: "%43",
  socket: "/tmp/tmux-1000/default",
  incarnation: 1,
  model: "opus",
  name: "slug-a-sup",
  previous: [],
  ...overrides,
});

const record = (overrides: Partial<PairRecord> = {}): PairRecord => ({
  slug: "slug-a",
  dir: "/home/user/repo",
  state: "running",
  stateReason: "settled",
  stateAt: "2026-11-28T19:52:37Z",
  admission: "open",
  incarnation: 1,
  spendCeilingUsd: 920,
  checkinsPath: null,
  donePath: null,
  updatedAt: "2026-11-28T20:10:25Z",
  closedAt: null,
  roles: { driver: role({ sessionId: "session-driver", paneId: "%42" }), supervisor: role() },
  ...overrides,
});

const build = (overrides: Partial<BuildPluginRunInput> = {}) =>
  buildPluginRun({
    record: record(),
    flags: null,
    registry: null,
    lastCheckIn: null,
    threadForSession: threadOf,
    messages: [],
    ...overrides,
  });

const flag = (kind: PluginRunFlag["kind"], raw: string): PluginRunFlag => ({ kind, raw });

/** dp lists previous incarnations oldest first, as in the capture. */
const supervisorWithHistory = (previousCount: number) =>
  role({
    sessionId: `session-${previousCount + 1}`,
    incarnation: previousCount + 1,
    previous: Array.from({ length: previousCount }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      incarnation: index + 1,
      endedAt: "2026-11-28T00:00:00Z",
    })),
  });

it.layer(NodeServices.layer)("buildPluginRun on the real capture", (it) => {
  it.effect("maps the driver and supervisor session ids from the capture to their threads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const read = decodePairStatus(
        yield* fs.readFileString(`${import.meta.dirname}/fixtures/pair-status.json`),
      );
      if (read.kind !== "ok") return expect.fail(`fixture did not decode: ${read.kind}`);
      const pair = read.value.find((candidate) => candidate.slug === "alpha-refactor")!;
      const run = build({ record: pair });
      expect(run.roles.driver).toMatchObject({
        role: "driver",
        sessionId: "00000000-0000-4000-8000-000000000002",
        threadId: "thread-00000000-0000-4000-8000-000000000002",
        threadIds: ["thread-00000000-0000-4000-8000-000000000002"],
        incarnation: 1,
        incarnations: 1,
        attachCommand: "tmux -S /tmp/tmux-1000/default attach -t %42",
      });
      expect(run.roles.supervisor).toMatchObject({
        role: "supervisor",
        sessionId: "00000000-0000-4000-8000-000000000003",
        threadId: "thread-00000000-0000-4000-8000-000000000003",
        incarnation: 196,
        incarnations: 6,
        threadIds: [3, 8, 7, 6, 5, 4].map(
          (id) => `thread-00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
        ),
      });
      expect([run.slug, run.state, run.spend.ceilingUsd]).toEqual([
        "alpha-refactor",
        "running",
        920,
      ]);
    }),
  );
});

describe("buildPluginRun roles", () => {
  it("folds 250 previous supervisor incarnations into one role, newest first, capped at 200", () => {
    const supervisor = build({
      record: record({ roles: { driver: role(), supervisor: supervisorWithHistory(250) } }),
    }).roles.supervisor;
    expect(supervisor.incarnations).toBe(251);
    expect(supervisor.threadId).toBe("thread-session-251");
    expect(supervisor.threadIds).toHaveLength(200);
    expect(supervisor.threadIds[0]).toBe("thread-session-251");
    expect(supervisor.threadIds[1]).toBe("thread-session-250");
    expect(supervisor.threadIds[199]).toBe("thread-session-52");
  });

  it("keeps all 200 threads when current plus previous is exactly 200", () => {
    const supervisor = build({
      record: record({ roles: { driver: role(), supervisor: supervisorWithHistory(199) } }),
    }).roles.supervisor;
    expect(supervisor.threadIds).toHaveLength(200);
    expect(supervisor.threadIds.at(-1)).toBe("thread-session-1");
  });

  it("drops sessions with no thread and lists a thread shared by two sessions once", () => {
    const threads: Record<string, string> = {
      "session-4": "thread-b",
      "session-3": "thread-a",
      "session-2": "thread-a",
    };
    const supervisor = build({
      record: record({ roles: { driver: role(), supervisor: supervisorWithHistory(3) } }),
      threadForSession: (sessionId) =>
        threads[sessionId] === undefined ? null : ThreadId.make(threads[sessionId]),
    }).roles.supervisor;
    expect(supervisor.threadIds).toEqual(["thread-b", "thread-a"]);
  });

  it("leaves an unbound role without a thread but keeps its earlier incarnations", () => {
    const driver = build({
      record: record({
        roles: {
          supervisor: role(),
          driver: role({
            sessionId: null,
            paneId: null,
            incarnation: 3,
            previous: [{ sessionId: "session-old", incarnation: 2, endedAt: null }],
          }),
        },
      }),
    }).roles.driver;
    expect(driver).toMatchObject({
      sessionId: null,
      threadId: null,
      threadIds: ["thread-session-old"],
      incarnations: 2,
      attachCommand: null,
    });
  });

  it.each([
    ["no socket", { socket: null }, null],
    ["no pane", { paneId: null }, null],
    [
      "a socket path with a space",
      { socket: "/tmp/my tmux/default" },
      "tmux -S '/tmp/my tmux/default' attach -t %43",
    ],
  ] as const)("builds the attach command for a role with %s", (_, overrides, expected) => {
    const run = build({
      record: record({ roles: { driver: role(), supervisor: role(overrides) } }),
    });
    expect(run.roles.supervisor.attachCommand).toBe(expected);
  });
});

describe("buildPluginRun flags and spend", () => {
  const AT = "2026-11-28T20:11:00.000Z";

  it("sets needsPersonCount from needs-person-1 and keeps the digest flags and time", () => {
    const flags = [
      flag("needs-person", "needs-person-1"),
      flag("spend-near-ceiling", "spend-near-ceiling"),
      flag("status-stale", "status-stale-12m"),
    ];
    const run = build({ flags: { flags, at: AT } });
    expect([run.needsPersonCount, run.done, run.flags, run.flagsAt]).toEqual([1, false, flags, AT]);
  });

  it.each([
    ["needs-person-3", 3],
    ["needs-person-x", 1],
  ])("reads %s as %i people needed", (raw, expected) => {
    expect(build({ flags: { flags: [flag("needs-person", raw)], at: AT } }).needsPersonCount).toBe(
      expected,
    );
  });

  it("marks the run done from a run-done flag and needs nobody without a needs-person flag", () => {
    const run = build({ flags: { flags: [flag("run-done", "run-done")], at: AT } });
    expect([run.done, run.needsPersonCount]).toEqual([true, 0]);
  });

  it("has no flags, no flag time and is not done before the first digest", () => {
    const run = build();
    expect([run.flags, run.flagsAt, run.done, run.needsPersonCount]).toEqual([[], null, false, 0]);
  });

  it("takes spend from the live registry and the ceiling from the pair record", () => {
    const run = build({
      registry: { reportedCostUsd: 187.29, costState: "estimated", touched: AT },
    });
    expect(run.spend).toEqual({ usd: 187.29, ceilingUsd: 920, state: "estimated", asOf: AT });
  });

  it("reports unknown spend when the run has no registry entry", () => {
    expect(build({ record: record({ spendCeilingUsd: null }) }).spend).toEqual({
      usd: null,
      ceilingUsd: null,
      state: "unknown",
      asOf: null,
    });
  });

  it("copies the record's state, timestamps, check-in and messages", () => {
    const run = build({
      record: record({ state: "closed", admission: "closed", closedAt: AT, stateReason: null }),
      lastCheckIn: { at: AT, text: "hb inc196" },
    });
    expect(run).toMatchObject({
      slug: "slug-a",
      dir: "/home/user/repo",
      state: "closed",
      stateReason: null,
      stateAt: "2026-11-28T19:52:37Z",
      admission: "closed",
      lastCheckIn: { at: AT, text: "hb inc196" },
      messages: [],
      updatedAt: "2026-11-28T20:10:25Z",
      closedAt: AT,
    });
  });
});

describe("roleSessions", () => {
  it("lists the current incarnation, then previous ones newest first", () => {
    const pair = record({ roles: { driver: role(), supervisor: supervisorWithHistory(3) } });
    expect(roleSessions(pair, "supervisor")).toEqual([
      { incarnation: 4, sessionId: "session-4", endedAt: null },
      { incarnation: 3, sessionId: "session-3", endedAt: "2026-11-28T00:00:00Z" },
      { incarnation: 2, sessionId: "session-2", endedAt: "2026-11-28T00:00:00Z" },
      { incarnation: 1, sessionId: "session-1", endedAt: "2026-11-28T00:00:00Z" },
    ]);
  });

  it("lists only previous incarnations for an unbound role", () => {
    const pair = record({
      roles: {
        supervisor: role(),
        driver: role({
          sessionId: null,
          previous: [{ sessionId: "session-old", incarnation: 1, endedAt: null }],
        }),
      },
    });
    expect(roleSessions(pair, "driver")).toEqual([
      { incarnation: 1, sessionId: "session-old", endedAt: null },
    ]);
  });
});

describe("runAttentionTransitions", () => {
  const AT = "2026-11-28T20:11:00.000Z";
  const SUPERVISOR_THREAD = "thread-session-current";
  const run = (
    slug: string,
    state: Partial<Pick<PluginRun, "needsPersonCount" | "state" | "done">> = {},
  ): PluginRun => ({ ...build({ record: record({ slug }) }), ...state });
  const event = (slug: string, kind: "needs-you" | "degraded" | "done") => ({
    slug,
    kind,
    threadId: SUPERVISOR_THREAD,
    at: AT,
  });

  it.each([
    ["needs-person rises from zero", run("a"), run("a", { needsPersonCount: 1 }), ["needs-you"]],
    [
      "needs-person rises from one",
      run("a", { needsPersonCount: 1 }),
      run("a", { needsPersonCount: 2 }),
      [],
    ],
    ["needs-person falls to zero", run("a", { needsPersonCount: 1 }), run("a"), []],
    ["state becomes degraded", run("a"), run("a", { state: "degraded" }), ["degraded"]],
    ["state stays degraded", run("a", { state: "degraded" }), run("a", { state: "degraded" }), []],
    ["state recovers from degraded", run("a", { state: "degraded" }), run("a"), []],
    ["the run becomes done", run("a"), run("a", { done: true }), ["done"]],
    ["the run stays done", run("a", { done: true }), run("a", { done: true }), []],
    ["nothing changes", run("a"), run("a"), []],
    [
      "the run closes while a person is still counted",
      run("a"),
      run("a", { state: "closed", needsPersonCount: 1 }),
      [],
    ],
  ] as const)("when %s", (_, before, after, kinds) => {
    expect(runAttentionTransitions([before], [after], AT)).toEqual(
      kinds.map((kind) => event("a", kind)),
    );
  });

  it("emits every condition already true for a slug new in next, in a fixed order", () => {
    expect(
      runAttentionTransitions(
        [run("a")],
        [run("a"), run("b", { done: true, state: "degraded", needsPersonCount: 2 })],
        AT,
      ),
    ).toEqual([event("b", "needs-you"), event("b", "degraded"), event("b", "done")]);
  });

  it("emits nothing for a new slug with no condition and for a slug that disappeared", () => {
    expect(
      runAttentionTransitions([run("gone", { needsPersonCount: 1 })], [run("fresh")], AT),
    ).toEqual([]);
  });

  it("emits for each slug independently", () => {
    expect(
      runAttentionTransitions(
        [run("a"), run("b")],
        [run("a", { done: true }), run("b", { needsPersonCount: 1 })],
        AT,
      ),
    ).toEqual([event("a", "done"), event("b", "needs-you")]);
  });
});
