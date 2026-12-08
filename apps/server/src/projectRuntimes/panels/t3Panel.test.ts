import { assert, describe, it } from "@effect/vitest";

import { decodeT3PanelV1 } from "./t3Panel.ts";

const usherdSample = JSON.stringify({
  version: 1,
  summary: [
    { label: "Pool", value: 0.0, max: 19.5, unit: "GB", state: "ok" },
    { label: "VM free", value: "21.5 GB" },
  ],
  sections: [
    {
      id: "jobs",
      title: "Jobs",
      rows: [
        {
          id: "ffa65e198c6b353cadd227d6d5f0a8dd",
          label: "build:project-runtimes:install",
          detail: "grant 4.0 GB, peak 1.2 GB, 1.9 GB with file cache, ran 4 min",
          state: "ok",
          startedAt: "2026-12-07T21:56:24.620Z",
          endedAt: "2026-12-07T22:01:03.025Z",
        },
        {
          id: "3285aea317beafd428b485987747da7c",
          label: "t3-panel-live-check",
          detail: "grant 4.0 GB, peak 0.0 GB, ran 40 s",
          state: "ok",
          startedAt: "2026-12-07T20:19:17.511Z",
          endedAt: "2026-12-07T20:19:57.523Z",
          threadId: "live-check-thread",
        },
      ],
    },
  ],
});

const decodeOk = (input: unknown) => {
  const decoded = decodeT3PanelV1(typeof input === "string" ? input : JSON.stringify(input));
  assert.equal(decoded._tag, "Ok");
  if (decoded._tag !== "Ok") throw new Error("unreachable");
  return decoded.result;
};

const panel = (extra: Record<string, unknown> = {}, rows: ReadonlyArray<unknown> = []) => ({
  version: 1,
  summary: [],
  sections: [{ id: "jobs", title: "Jobs", rows }],
  ...extra,
});

const row = (extra: Record<string, unknown> = {}) => ({
  id: "job-1",
  label: "Job",
  state: "ok",
  ...extra,
});

describe("decodeT3PanelV1", () => {
  it("accepts a real usherd sample", () => {
    const result = decodeOk(usherdSample);
    assert.deepEqual(result.summary, [
      { label: "Pool", value: 0, max: 19.5, unit: "GB", state: "ok" },
      { label: "VM free", value: "21.5 GB", state: "info" },
    ]);
    assert.equal(result.sections[0]?.rows.length, 2);
    assert.equal(result.sections[0]?.rows[1]?.threadId, "live-check-thread");
  });

  it("drops unknown top-level, row and summary fields", () => {
    const result = decodeOk(
      panel({ extra: true, summary: [{ label: "A", value: 1, state: "ok", color: "red" }] }, [
        row({ color: "red", nested: { a: 1 } }),
      ]),
    );
    assert.deepEqual(Object.keys(result), ["summary", "sections"]);
    assert.deepEqual(result.summary, [{ label: "A", value: 1, state: "ok" }]);
    assert.deepEqual(result.sections[0]?.rows, [{ id: "job-1", label: "Job", state: "ok" }]);
  });

  it("turns an unknown row state or summary state into info", () => {
    const result = decodeOk(
      panel({ summary: [{ label: "A", value: 1, state: "exploding" }] }, [
        row({ state: "paused" }),
      ]),
    );
    assert.equal(result.summary[0]?.state, "info");
    assert.equal(result.sections[0]?.rows[0]?.state, "info");
  });

  it("rejects an unsupported version and names it", () => {
    const decoded = decodeT3PanelV1(JSON.stringify({ ...panel(), version: 2 }));
    assert.equal(decoded._tag, "Invalid");
    if (decoded._tag === "Invalid") assert.include(decoded.message, "2");
  });

  it("rejects output that is not JSON", () => {
    assert.equal(decodeT3PanelV1("usherd: starting\n")._tag, "Invalid");
  });

  it("drops a row with no id and keeps its siblings", () => {
    const result = decodeOk(
      panel({}, [row({ id: "a" }), { label: "No id", state: "ok" }, row({ id: "b" })]),
    );
    assert.deepEqual(
      result.sections[0]?.rows.map((entry) => entry.id),
      ["a", "b"],
    );
  });

  it("removes estimateSeconds from a running row and keeps it on a queued row", () => {
    const result = decodeOk(
      panel({}, [
        row({ id: "run", state: "running", estimateSeconds: 30 }),
        row({ id: "wait", state: "queued", estimateSeconds: 30 }),
      ]),
    );
    const [running, queued] = result.sections[0]?.rows ?? [];
    assert.isUndefined(running?.estimateSeconds);
    assert.equal(queued?.estimateSeconds, 30);
  });

  it("cuts 150 rows to 100", () => {
    const rows = Array.from({ length: 150 }, (_, index) => row({ id: `job-${index}` }));
    assert.equal(decodeOk(panel({}, rows)).sections[0]?.rows.length, 100);
  });

  it("cuts a 1,000-character label to 200", () => {
    const result = decodeOk(panel({}, [row({ label: "x".repeat(1000) })]));
    assert.equal(result.sections[0]?.rows[0]?.label.length, 200);
  });
});
