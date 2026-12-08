import { describe, it, expect } from "vite-plus/test";
import {
  WorkstreamDigest,
  ThreadId,
  EnvironmentId,
  type WorkstreamStatus,
  type WorkstreamBrief,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  PlacementRunner,
  machineState,
  briefContext,
  chooseOrganizer,
  readDigestChunks,
  briefWriteState,
} from "./engineHelpers";
import { dictionary } from "./dictionary";
const decodeDigest = Schema.decodeSync(WorkstreamDigest);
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
