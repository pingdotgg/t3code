import { describe, expect, it } from "@effect/vitest";

import { summarizeFrame } from "./recorder/frames.ts";
import { readSample, type Event, type Expected } from "./samples.ts";

const expected: Expected = {
  request: {
    run: "1",
    bundle: 1,
    variant: "",
    machines: 2,
    holdSeconds: 30,
    expire: false,
    dropOnReturn: false,
    thread: null,
    forget: false,
    pair: [],
  },
  bundle: "bundle-b",
  shell: "shell",
  savedMachines: 3,
  returns: 0,
};

const native: Event[] = [
  { e: "process", t: 1_000, shell: "shell", thermal: 0 },
  { e: "app", t: 1_200, state: "didBecomeActive" },
  { e: "firstFrame", t: 1_900 },
];
const js: Event[] = [
  { e: "bundle", t: 1_300, id: "bundle-b", variant: "" },
  ...["one", "two", "off"].map((env) => ({ e: "machine", t: 1_400, env })),
  { e: "ws:request", t: 1_500, s: 1, id: "0", tag: "subscribeServerConfig" },
  { e: "ws:frame", t: 1_600, s: 1, id: "0", kinds: { snapshotUnchanged: 1 }, chars: 400 },
  { e: "shell", t: 1_700, env: "one", status: "live" },
  { e: "conn", t: 1_750, env: "one", phase: "connected" },
  { e: "shell", t: 2_200, env: "two", status: "live" },
  { e: "conn", t: 2_300, env: "two", phase: "connected" },
  { e: "done", t: 3_300, window: 0, timedOut: false },
];

describe("readSample", () => {
  it("counts only the machines that can answer", () => {
    const sample = readSample({ native, js }, expected);
    expect(sample.problems).toEqual([]);
    expect(sample.times).toMatchObject({
      firstFrame: 900,
      halfCurrent: 700,
      allCurrent: 1_200,
      allCurrentVisible: 1_200,
      allConnected: 1_300,
    });
    expect(sample).toMatchObject({ configHits: 1, configMisses: 0 });
  });

  it("counts a machine that never answered as the whole wait, not as a faster launch", () => {
    const sample = readSample(
      { native, js: js.filter((event) => event.env !== "two" || event.e === "machine") },
      expected,
    );
    expect(sample.times.allCurrent).toBe(2_300);
    expect(sample.missing).toContain("allCurrent");
  });

  it("counts a launch that never drew anything as the whole wait", () => {
    const blank = native.filter((event) => event.e !== "firstFrame");
    const sample = readSample({ native: blank, js }, expected);
    expect(sample.times.allCurrentVisible).toBe(2_300);
    expect(sample.missing).toContain("firstFrame");
  });

  it.each([
    ["another bundle", native, [{ ...js[0]!, id: "bundle-a" }, ...js.slice(1)]],
    ["another build", [{ ...native[0]!, shell: "other" }, ...native.slice(1)], js],
    ["the app restarted", [...native, { ...native[0]!, t: 2_500 }], js],
    ["covered", [...native, { e: "app", t: 2_000, state: "willResignActive" }], js],
    ["0 of 1 recordings", native, js.slice(0, -1)],
    ["saved machines", native, js.filter((event) => event.env !== "off")],
    ["throttling", [{ ...native[0]!, thermal: 2 }, ...native.slice(1)], js],
    ["no native recording", [], js],
    ["no machine answered", native, js.filter((event) => event.status !== "live")],
  ] satisfies ReadonlyArray<[string, Event[], Event[], Partial<Expected["request"]>?]>)(
    "rejects a run: %s",
    (reason, nativeEvents, jsEvents) => {
      const sample = readSample({ native: nativeEvents, js: jsEvents }, expected);
      expect(sample.problems.join()).toContain(reason);
    },
  );

  it("rejects a launch whose link never arrived, instead of calling it slow", () => {
    const request = { ...expected.request, thread: "a-thread" };
    const sample = readSample({ native, js }, { ...expected, request });
    expect(sample.problems).toEqual(["the link did not open the thread"]);
  });

  it("measures each return from the moment the app comes back", () => {
    const sample = readSample(
      {
        native: [
          ...native,
          { e: "app", t: 9_000, state: "willEnterForeground" },
          { e: "app", t: 9_040, state: "didBecomeActive" },
        ],
        js: [
          ...js,
          { e: "dropped", t: 9_050, count: 2 },
          { e: "shell", t: 9_300, env: "one", status: "live" },
          { e: "shell", t: 9_400, env: "two", status: "live" },
          { e: "done", t: 10_400, window: 1, timedOut: false },
        ],
      },
      { ...expected, returns: 1 },
    );
    expect(sample.problems).toEqual([]);
    expect(sample.times).toMatchObject({ halfCurrent: 300, allCurrent: 400 });
  });
});

it("recognizes a config reply that arrived in parts, without keeping its content", () => {
  const reply = `{"_tag":"Chunk","requestId":"28","values":[{"version":1,"type":"snapshotUnchanged","secret":"${"x".repeat(200)}"}]}`;
  expect(summarizeFrame([`\u001e${reply.slice(0, 90)}`, reply.slice(90)])).toEqual({
    tag: "Chunk",
    id: "28",
    chars: reply.length,
    kinds: { snapshotUnchanged: 1 },
  });
});
