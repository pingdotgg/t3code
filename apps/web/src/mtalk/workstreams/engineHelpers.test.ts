import { describe, it, expect } from "vite-plus/test";
import {
  WorkstreamDigest,
  WorkstreamBrief,
  ThreadId,
  EnvironmentId,
  type WorkstreamStatus,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  PlacementRunner,
  machineState,
  briefContext,
  chooseOrganizer,
  readDigestChunks,
  briefWriteState,
  briefReadState,
  briefReadPlan,
  failBriefReads,
  briefDigestsReady,
  placementInputThreads,
} from "./engineHelpers";
import { dictionary } from "./dictionary";
const decodeDigest = Schema.decodeSync(WorkstreamDigest);
const decodeBrief = Schema.decodeSync(WorkstreamBrief);
const status = (state: WorkstreamStatus["state"]): WorkstreamStatus => ({
  state,
  selection: null,
  model: null,
  unavailableUntil: null,
  accounts: [],
  placements: [],
});
describe("workstream engine", () => {
  it("elects the lowest ready, operable machine regardless of input or primary order", () => {
    const a = EnvironmentId.make("a"),
      b = EnvironmentId.make("b"),
      z = EnvironmentId.make("z");
    const machines = [
      { id: z, status: status("ready") },
      { id: a, status: status("ready") },
      { id: b, status: status("ready") },
    ];
    expect(chooseOrganizer(machines, new Set([a, b, z]))?.id).toBe(a);
    expect(chooseOrganizer(machines, new Set([b, z]))?.id).toBe(b);
    expect(
      chooseOrganizer([{ id: a, status: status("paused") }, machines[0]!], new Set([a, z]))?.id,
    ).toBe(z);
    expect(chooseOrganizer(machines, new Set())).toBeUndefined();
    expect(
      machineState(
        new Map([
          [a, status("paused")],
          [z, status("ready")],
        ]),
        [a, z],
        new Set([a]),
      ),
    ).toMatchObject({
      organizer: a,
      organizerStatus: { state: "paused" },
      status: { state: "ready" },
    });
  });
  it("reads 301 digests in bounded requests and records only successful chunks", async () => {
    const ids = Array.from({ length: 301 }, (_, i) => String(i));
    const recorded: string[] = [];
    const requests: string[][] = [];
    expect(
      await readDigestChunks(
        ids,
        async (chunk) => {
          requests.push([...chunk]);
          return { ok: true, value: chunk };
        },
        (chunk) => recorded.push(...chunk),
      ),
    ).toBe(true);
    expect(requests.map((c) => c.length)).toEqual([300, 1]);
    expect(recorded).toEqual(ids);
    recorded.length = 0;
    let count = 0;
    expect(
      await readDigestChunks(
        ids,
        async (chunk) => (++count === 1 ? { ok: true, value: chunk } : { ok: false }),
        (chunk) => recorded.push(...chunk),
      ),
    ).toBe(false);
    expect(recorded).toEqual(ids.slice(0, 300));
  });
  it("keeps a refresh error on refusal, clearing it only after a written brief", () => {
    const state = {
      briefs: dictionary({ Feature: null }),
      briefErrors: dictionary({ Feature: true }),
    };
    expect(
      briefWriteState("Feature", { brief: null, written: false }, state).briefErrors.Feature,
    ).toBe(true);
    expect(briefWriteState("Feature", null, state).briefErrors.Feature).toBe(true);
    expect(
      briefWriteState("Feature", null, { ...state, briefErrors: dictionary({ Feature: false }) })
        .briefErrors.Feature,
    ).toBe(true);
    expect(
      briefWriteState("Feature", { brief: null, written: true }, state).briefErrors.Feature,
    ).toBe(false);
  });
  it("keeps every name dictionary safe before and after updates and JSON hydration", () => {
    let cache = dictionary<string>();
    expect(cache.constructor).toBeUndefined();
    cache = dictionary(cache, JSON.parse('{"__proto__":"proto","constructor":"ctor"}'));
    expect(cache.__proto__).toBe("proto");
    expect(cache.constructor).toBe("ctor");
    expect(Object.getPrototypeOf(cache)).toBeNull();
    let state = {
      briefs: dictionary<WorkstreamBrief | null>({ Other: null }),
      briefErrors: dictionary({ Other: true }),
    };
    for (const name of ["__proto__", "constructor"]) {
      expect(state.briefs[name]).toBeUndefined();
      state = briefWriteState(name, { brief: null, written: true }, state);
      expect(state.briefs[name]).toBeNull();
      expect(state.briefErrors[name]).toBe(false);
      expect(Object.getPrototypeOf(state.briefs)).toBeNull();
    }
  });
});

it("keeps a read-only device's ready and paused views, including disconnected last-known status", () => {
  const a = EnvironmentId.make("a"),
    b = EnvironmentId.make("b");
  const statuses = new Map([
    [a, status("unconfigured")],
    [b, status("ready")],
  ]);
  expect(machineState(statuses, [a, b], new Set())).toMatchObject({
    organizer: null,
    status: { state: "ready" },
  });
  expect(machineState(statuses, [a], new Set([a]))).toMatchObject({
    organizer: null,
    status: { state: "ready" },
  });
  statuses.set(b, status("paused"));
  expect(machineState(statuses, [a, b], new Set())).toMatchObject({
    organizer: null,
    status: { state: "paused" },
  });
  statuses.set(b, status("unconfigured"));
  expect(machineState(statuses, [a, b], new Set()).status?.state).toBe("unconfigured");
});
it("a refused placement neither reads status nor retries before its floor, but accepts a changed signature", async () => {
  const runner = new PlacementRunner();
  let calls = 0,
    statusCalls = 0;
  const place = async () => {
    calls++;
    return { placements: [], ran: false, nextAt: 120_000 };
  };
  const afterRun = async () => {
    statusCalls++;
  };
  await runner.run("same", 0, place, afterRun);
  await runner.run("same", 1, place, afterRun);
  await runner.run("same", 119_999, place, afterRun);
  expect(calls).toBe(1);
  expect(statusCalls).toBe(0);
  await runner.run("changed", 119_999, place, afterRun);
  expect(calls).toBe(2);
  await runner.run("changed", 120_000, async () => ({ placements: [], ran: true }), afterRun);
  expect(statusCalls).toBe(1);
});
it("uses already loaded digests after a later chunk fails and marks only absent context unavailable", async () => {
  const env = EnvironmentId.make("a");
  const offline = EnvironmentId.make("offline");
  const refs = ["loaded", "missing", "offline"].map((id) => ({
    environmentId: id === "offline" ? offline : env,
    threadId: ThreadId.make(id),
    title: id,
  }));
  const digest = decodeDigest({
    ...refs[0]!,
    messageCount: 2,
    latestMessageId: "m2",
    firstUser: "goal",
    lastUser: "goal",
    ownerMessages: [],
    lastAssistant: "progress",
    finished: true,
  });
  const loaded: (typeof digest)[] = [];
  await readDigestChunks(
    Array.from({ length: 301 }, (_, i) => i),
    async (chunk) => (chunk[0] === 0 ? { ok: true, value: [digest] } : { ok: false }),
    (_, value) => loaded.push(...value),
  );
  const context = briefContext(refs, loaded, [env]);
  expect(context.digests).toEqual([digest]);
  expect(context.unavailable.map((t) => t.threadId)).toEqual(["missing", "offline"]);
});

it("preserves cached briefs on refusal and accepts only newer replies, scheduling three reads", () => {
  const brief = decodeBrief({
    name: "Feature",
    goal: "Ship",
    where: "Here",
    nextStep: "Next",
    model: "Luna",
    writtenAt: 200,
    replies: [],
    activity: { threads: [], prs: [] },
  });
  expect(
    briefWriteState(
      "Feature",
      { written: false, brief: null },
      { briefs: dictionary(), briefErrors: dictionary() },
      1000,
    ).briefs.Feature,
  ).toBeUndefined();
  const state = {
    briefs: dictionary({ Feature: brief }),
    briefErrors: dictionary({ Feature: true }),
  };
  for (const incoming of [null, { ...brief, writtenAt: 100 }, { ...brief, writtenAt: 300 }]) {
    const result = briefWriteState("Feature", { written: false, brief: incoming }, state, 1000);
    expect(result.briefs.Feature?.writtenAt).toBe(incoming?.writtenAt === 300 ? 300 : 200);
    expect(result.briefRechecks.get("Feature")).toEqual({ remaining: 3, nextAt: 31000 });
  }
});
it("waits for organizer confirmation of an absent brief and accepts any machine's brief immediately", () => {
  const a = EnvironmentId.make("a"),
    b = EnvironmentId.make("b");
  const state = {
    organizer: a,
    briefs: dictionary<WorkstreamBrief | null>(),
    goals: dictionary<string | null>(),
    briefMissing: new Map<string, EnvironmentId>(),
  };
  expect(
    briefReadState("Feature", b, { brief: null, goal: null }, state).briefs.Feature,
  ).toBeUndefined();
  const confirmed = briefReadState("Feature", a, { brief: null, goal: null }, state);
  expect(confirmed.briefs.Feature).toBeNull();
  expect(confirmed.briefMissing.get("Feature")).toBe(a);
  const brief = decodeBrief({
    name: "Feature",
    goal: "Ship",
    where: "Here",
    nextStep: "Next",
    model: "Luna",
    writtenAt: 200,
    replies: [],
    activity: { threads: [], prs: [] },
  });
  const loaded = briefReadState("Feature", b, { brief, goal: null }, state);
  expect(loaded.briefs.Feature).toEqual(brief);
  expect(
    briefReadState("Feature", a, { brief: null, goal: null }, { ...state, ...loaded }).briefs
      .Feature,
  ).toEqual(brief);
});
it("waits for every member's digest, including members outside the newest twelve", () => {
  const environmentId = EnvironmentId.make("a");
  const threads = Array.from({ length: 13 }, (_, i) => ({
    environmentId,
    threadId: ThreadId.make(String(i)),
  }));
  const state = {
    digests: [],
    digestMissing: new Set(
      threads.slice(0, 12).map((t) => JSON.stringify([t.environmentId, t.threadId])),
    ),
    digestMachines: new Map<EnvironmentId, "ready" | "failed">(),
  };
  expect(briefDigestsReady(threads, state, [environmentId])).toBe(false);
  state.digestMissing.add(JSON.stringify([environmentId, "12"]));
  expect(briefDigestsReady(threads, state, [environmentId])).toBe(true);
  state.digestMissing.clear();
  state.digestMachines.set(environmentId, "failed");
  expect(briefDigestsReady(threads, state, [environmentId])).toBe(true);
});

it("bounds brief reads to supported connected machines, backs failures off, and refreshes stale opens and refusals", () => {
  const a = EnvironmentId.make("a"),
    b = EnvironmentId.make("b"),
    old = EnvironmentId.make("old");
  const reads = new Map<string, number>();
  const retryAt = new Map<string, number>([[`b:${b}`, 300_000]]);
  expect(
    briefReadPlan(["Feature"], [a, b], [a, b, old], reads, retryAt, new Map(), 0).requests,
  ).toEqual([{ id: a, names: ["Feature"] }]);
  reads.set(JSON.stringify([a, "Feature"]), 0);
  const open = new Map([["Feature", { remaining: 1, nextAt: 299_999, staleOnly: true }]]);
  expect(briefReadPlan(["Feature"], [a], [a], reads, retryAt, open, 299_999).requests).toEqual([]);
  const stale = new Map([["Feature", { remaining: 1, nextAt: 300_000, staleOnly: true }]]);
  expect(
    briefReadPlan(["Feature"], [a, b], [a, b], reads, retryAt, stale, 300_000).requests,
  ).toHaveLength(2);
  let rechecks = briefWriteState(
    "Feature",
    { written: false, brief: null },
    { briefs: dictionary(), briefErrors: dictionary() },
    0,
  ).briefRechecks;
  expect(briefReadPlan(["Feature"], [a], [a], reads, retryAt, rechecks, 29_999).requests).toEqual(
    [],
  );
  for (const now of [30_000, 60_000, 90_000]) {
    const plan = briefReadPlan(["Feature"], [a], [a], reads, retryAt, rechecks, now);
    expect(plan.requests).toEqual([{ id: a, names: ["Feature"] }]);
    reads.set(JSON.stringify([a, "Feature"]), now);
    rechecks = plan.rechecks;
  }
  expect(briefReadPlan(["Feature"], [a], [a], reads, retryAt, rechecks, 120_000).requests).toEqual(
    [],
  );
  reads.clear();
  expect(
    briefReadPlan(["Feature"], [a], [a], reads, retryAt, rechecks, 120_000).requests,
  ).toHaveLength(1);
});

it("keeps refused-write and stale-open rechecks pending while the only machine backs off", () => {
  const id = EnvironmentId.make("a");
  const reads = new Map([[JSON.stringify([id, "Feature"]), 0]]);
  const retryAt = new Map([[`b:${id}`, 600_000]]);
  for (const staleOnly of [false, true]) {
    const rechecks = new Map([["Feature", { remaining: 3, nextAt: 300_000, staleOnly }]]);
    for (const now of [300_000, 330_000, 360_000]) {
      const plan = briefReadPlan(["Feature"], [id], [id], reads, retryAt, rechecks, now);
      expect(plan.requests).toEqual([]);
      expect(plan.due.size).toBe(0);
      expect(plan.rechecks.get("Feature")?.remaining).toBe(3);
    }
    const recovered = briefReadPlan(["Feature"], [id], [id], reads, retryAt, rechecks, 600_000);
    expect(recovered.requests).toEqual([{ id, names: ["Feature"] }]);
    expect(recovered.rechecks.get("Feature")?.remaining).toBe(2);
  }
});

it("retries both failed and skipped names after another machine consumes their rechecks", () => {
  const a = EnvironmentId.make("a"),
    b = EnvironmentId.make("b");
  const names = ["First", "Skipped"];
  const reads = new Map(
    [a, b].flatMap((id) => names.map((name) => [JSON.stringify([id, name]), 0] as const)),
  );
  const retryAt = new Map<string, number>();
  let rechecks = new Map(names.map((name) => [name, { remaining: 3, nextAt: 30_000 }]));
  const initial = briefReadPlan(names, [a, b], [a, b], reads, retryAt, rechecks, 30_000);
  const failing = initial.requests.find((r) => r.id === a)!;
  failBriefReads(reads, retryAt, a, failing.names, 30_000);
  rechecks = initial.rechecks;
  for (const now of [60_000, 90_000]) {
    const plan = briefReadPlan(names, [a, b], [a, b], reads, retryAt, rechecks, now);
    expect(plan.requests.map((r) => r.id)).toEqual([b]);
    rechecks = plan.rechecks;
  }
  expect([...rechecks.values()].every((r) => r.remaining === 0)).toBe(true);
  expect(briefReadPlan(names, [a, b], [a, b], reads, retryAt, rechecks, 330_000).requests).toEqual([
    { id: a, names },
  ]);
});

describe("placementInputThreads", () => {
  it("keeps placed anchors without a digest and drops unplaced threads without one", () => {
    const env = EnvironmentId.make("a");
    const t = (id: string, tags: readonly string[]) => ({
      environmentId: env,
      threadId: ThreadId.make(id),
      tags,
    });
    const movedAwaySource = t("source", ["ws:Release"]);
    const modelPlacedOld = t("old", ["ws~:Uber POC"]);
    const removed = t("removed", ["ws:-"]);
    const unplacedNoDigest = t("pending", []);
    const unplacedWithDigest = t("ready", []);
    const kept = placementInputThreads(
      [movedAwaySource, modelPlacedOld, removed, unplacedNoDigest, unplacedWithDigest],
      [{ environmentId: env, threadId: ThreadId.make("ready") }],
    ).map((x) => x.threadId);
    expect(kept).toEqual(["source", "old", "removed", "ready"]);
  });
});
