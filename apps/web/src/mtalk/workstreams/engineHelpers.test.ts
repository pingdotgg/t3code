import { describe, it, expect } from "vite-plus/test";
import { EnvironmentId, type WorkstreamStatus, type WorkstreamBrief } from "@t3tools/contracts";
import { chooseOrganizer, readDigestChunks, briefWriteState } from "./engineHelpers";
import { dictionary } from "./dictionary";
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
