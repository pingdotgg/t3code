import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  classifyFlag,
  decodePairStatus,
  derivePairFlags,
  nextPairFlagChangeMs,
  type PairRecord,
  parseLastCheckIn,
} from "./pairStatus.ts";

const fixture = (name: string) =>
  FileSystem.FileSystem.use((fs) => fs.readFileString(`${import.meta.dirname}/fixtures/${name}`));

const minimalRecord = {
  initiative: "slug-a",
  dir: "/home/user/repo",
  state: "running",
  state_reason: "",
  state_at: "",
  admission: "open",
  incarnation: 1,
  spend_ceiling_usd: 0,
  updated_at: "2026-11-28T20:00:00Z",
  closed_at: "",
  paths: { checkins: "", done: "" },
  arm: { last_heartbeat_at: "" },
  cadence: { heartbeat_minutes: 0 },
  roles: {
    driver: { session_id: "", pane_id: "", socket: "", incarnation: 0, previous: null },
    supervisor: null,
  },
};

const statusOf = (pairs: unknown, envelope: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, type: "pair-status", pairs, ...envelope });

it.layer(NodeServices.layer)("decodePairStatus on the real capture", (it) => {
  const decodeFixture = Effect.gen(function* () {
    const read = decodePairStatus(yield* fixture("pair-status.json"));
    if (read.kind !== "ok") return expect.fail(`fixture did not decode: ${read.kind}`);
    return new Map(read.value.map((record) => [record.slug, record]));
  });

  it.effect("decodes every pair and ignores fields the server does not read", () =>
    Effect.gen(function* () {
      const records = yield* decodeFixture;
      expect([...records.keys()]).toEqual([
        "alpha-refactor",
        "beta-cleanup",
        "gamma-docs",
        "delta-sweep",
      ]);
      expect(records.get("alpha-refactor")).toEqual({
        slug: "alpha-refactor",
        dir: "/home/user/projects/alpha",
        state: "running",
        stateReason: "settled",
        stateAt: "2026-11-28T19:52:37.051037871Z",
        admission: "open",
        incarnation: 196,
        spendCeilingUsd: 920,
        checkinsPath: "/home/user/.claude/initiatives/.pairs/alpha-refactor/checkins.md",
        donePath: "/home/user/projects/alpha/.claude/work/pair-alpha-refactor/DONE",
        updatedAt: "2026-11-28T20:10:25.509766593Z",
        closedAt: null,
        lastHeartbeatAt: "2026-11-28T20:10:22.956909499Z",
        heartbeatMinutes: 30,
        roles: {
          driver: {
            sessionId: "00000000-0000-4000-8000-000000000002",
            paneId: "%42",
            socket: "/tmp/tmux-1000/default",
            incarnation: 1,
            model: "sonnet",
            name: "alpha-refactor-1a2b3c-drv",
            previous: [],
          },
          supervisor: {
            sessionId: "00000000-0000-4000-8000-000000000003",
            paneId: "%43",
            socket: "/tmp/tmux-1000/default",
            incarnation: 196,
            model: "opus",
            name: "alpha-refactor-1a2b3c-sup",
            previous: [
              {
                sessionId: "00000000-0000-4000-8000-000000000004",
                incarnation: 191,
                endedAt: "2026-11-28T17:56:58.533684946Z",
              },
              {
                sessionId: "00000000-0000-4000-8000-000000000005",
                incarnation: 192,
                endedAt: "2026-11-28T18:24:24.071197957Z",
              },
              {
                sessionId: "00000000-0000-4000-8000-000000000006",
                incarnation: 193,
                endedAt: "2026-11-28T18:51:48.122191552Z",
              },
              {
                sessionId: "00000000-0000-4000-8000-000000000007",
                incarnation: 194,
                endedAt: "2026-11-28T19:19:17.796751168Z",
              },
              {
                sessionId: "00000000-0000-4000-8000-000000000008",
                incarnation: 195,
                endedAt: "2026-11-28T19:49:35.508539892Z",
              },
            ],
          },
        },
      } satisfies PairRecord);
    }),
  );

  it.effect("keeps a closed pair's close time and reads its null previous list as empty", () =>
    Effect.gen(function* () {
      const closed = (yield* decodeFixture).get("gamma-docs");
      expect(closed?.state).toBe("closed");
      expect(closed?.admission).toBe("closed");
      expect(closed?.closedAt).toBe("2026-11-21T16:02:51.087790463Z");
      expect(closed?.roles.supervisor.previous).toEqual([]);
    }),
  );
});

describe("decodePairStatus", () => {
  it("turns Go's empty strings, zero ceiling and null lists into nulls and empty lists", () => {
    const read = decodePairStatus(statusOf([minimalRecord]));
    expect(read).toEqual({
      kind: "ok",
      value: [
        {
          slug: "slug-a",
          dir: "/home/user/repo",
          state: "running",
          stateReason: null,
          stateAt: null,
          admission: "open",
          incarnation: 1,
          spendCeilingUsd: null,
          checkinsPath: null,
          donePath: null,
          updatedAt: "2026-11-28T20:00:00Z",
          closedAt: null,
          lastHeartbeatAt: null,
          heartbeatMinutes: 0,
          roles: {
            driver: {
              sessionId: null,
              paneId: null,
              socket: null,
              incarnation: 0,
              model: null,
              name: null,
              previous: [],
            },
            supervisor: {
              sessionId: null,
              paneId: null,
              socket: null,
              incarnation: 0,
              model: null,
              name: null,
              previous: [],
            },
          },
        },
      ],
    });
  });

  it("reads a null pairs list as no pairs", () => {
    expect(decodePairStatus(statusOf(null))).toEqual({ kind: "ok", value: [] });
  });

  it("skips a record with an unknown state or admission and keeps the rest", () => {
    const read = decodePairStatus(
      statusOf([
        { ...minimalRecord, initiative: "first" },
        { ...minimalRecord, initiative: "future", state: "some-future-state" },
        { ...minimalRecord, initiative: "paused", admission: "paused" },
        { ...minimalRecord, initiative: "last" },
      ]),
    );
    expect(read.kind).toBe("ok");
    expect(read.kind === "ok" ? read.value.map((record) => record.slug) : []).toEqual([
      "first",
      "last",
    ]);
  });

  it.each([
    ["version 2", statusOf([minimalRecord], { v: 2 })],
    ["a version given as a string", statusOf([minimalRecord], { v: "1" })],
    ["no version", JSON.stringify({ type: "pair-status", pairs: [] })],
    [
      "a tab-error payload",
      JSON.stringify({ v: 1, type: "tab-error", ok: false, code: "pair_not_found" }),
    ],
    ["a pair-error payload", JSON.stringify({ v: 1, type: "pair-error", ok: false })],
    ["a pair-status without pairs", JSON.stringify({ v: 1, type: "pair-status" })],
    ["text that is not JSON", "dp: no pair record\n"],
    ["a JSON array", "[]"],
    ["empty output", ""],
  ])("reports %s as incompatible", (_, stdout) => {
    expect(decodePairStatus(stdout).kind).toBe("incompatible");
  });
});

describe("decodePairStatus heartbeat fields", () => {
  const read = (fields: Record<string, unknown>) => {
    const result = decodePairStatus(statusOf([{ ...minimalRecord, ...fields }]));
    if (result.kind !== "ok") return expect.fail(`did not decode: ${result.kind}`);
    return result.value[0]!;
  };

  it("reads the last heartbeat and the heartbeat cadence from the record", () => {
    const record = read({
      arm: { last_heartbeat_at: "2026-11-28T20:10:22.5Z" },
      cadence: { heartbeat_minutes: 30 },
    });
    expect([record.lastHeartbeatAt, record.heartbeatMinutes]).toEqual([
      "2026-11-28T20:10:22.5Z",
      30,
    ]);
  });

  it.each([
    ["absent arm and cadence", { arm: undefined, cadence: undefined }],
    ["null arm and cadence", { arm: null, cadence: null }],
    ["an arm without a heartbeat", { arm: {}, cadence: {} }],
  ])("reads %s as no heartbeat and no cadence", (_, fields) => {
    const record = read(fields);
    expect([record.lastHeartbeatAt, record.heartbeatMinutes]).toEqual([null, null]);
  });

  it("keeps the state reason on a degraded pair", () => {
    expect(read({ state: "degraded", state_reason: "supervisor_gone" }).stateReason).toBe(
      "supervisor_gone",
    );
  });
});

describe("derivePairFlags", () => {
  const HEARTBEAT = "2026-11-28T20:00:00.000Z";
  const HEARTBEAT_MS = Date.parse(HEARTBEAT);
  const minutes = (count: number) => count * 60_000;
  const record = (overrides: { [K in keyof PairRecord]?: PairRecord[K] | undefined } = {}) =>
    ({
      slug: "slug-a",
      dir: "/home/user/repo",
      state: "running",
      stateReason: null,
      stateAt: null,
      admission: "open",
      incarnation: 1,
      spendCeilingUsd: null,
      checkinsPath: null,
      donePath: null,
      updatedAt: HEARTBEAT,
      closedAt: null,
      lastHeartbeatAt: HEARTBEAT,
      heartbeatMinutes: 30,
      roles: {
        driver: {
          sessionId: null,
          paneId: null,
          socket: null,
          incarnation: 0,
          model: null,
          name: null,
          previous: [],
        },
        supervisor: {
          sessionId: null,
          paneId: null,
          socket: null,
          incarnation: 0,
          model: null,
          name: null,
          previous: [],
        },
      },
      ...overrides,
    }) as PairRecord;
  const raws = (pair: PairRecord, nowMs: number) =>
    derivePairFlags(pair, nowMs).map((flag) => flag.raw);

  it.each([
    ["now", 0, []],
    ["exactly twice the cadence", minutes(60), []],
    ["one millisecond past twice the cadence", minutes(60) + 1, ["heartbeat-late"]],
    ["61 minutes after", minutes(61), ["heartbeat-late"]],
    ["five hours after", minutes(300), ["heartbeat-late"]],
  ])("flags a running pair's heartbeat %s", (_, elapsed, expected) => {
    expect(raws(record(), HEARTBEAT_MS + elapsed)).toEqual(expected);
  });

  it("scales the threshold with the cadence", () => {
    const pair = record({ heartbeatMinutes: 10 });
    expect(raws(pair, HEARTBEAT_MS + minutes(20))).toEqual([]);
    expect(raws(pair, HEARTBEAT_MS + minutes(21))).toEqual(["heartbeat-late"]);
  });

  it("classifies the late flag as heartbeat-late", () => {
    expect(derivePairFlags(record(), HEARTBEAT_MS + minutes(75))).toEqual([
      { kind: "heartbeat-late", raw: "heartbeat-late" },
    ]);
  });

  it("gives the same flags however long the heartbeat has been late", () => {
    expect(derivePairFlags(record(), HEARTBEAT_MS + minutes(61))).toEqual(
      derivePairFlags(record(), HEARTBEAT_MS + minutes(62)),
    );
  });

  it.each([
    ["degraded", "degraded"],
    ["maintenance", "maintenance"],
    ["closing", "closing"],
    ["closed", "closed"],
  ] as const)("does not flag a late heartbeat on a %s pair", (_, state) => {
    expect(raws(record({ state }), HEARTBEAT_MS + minutes(500))).toEqual([]);
  });

  it.each([
    ["no heartbeat recorded", { lastHeartbeatAt: null }],
    ["an unreadable heartbeat time", { lastHeartbeatAt: "yesterday" }],
    ["no cadence", { heartbeatMinutes: null }],
    ["a zero cadence", { heartbeatMinutes: 0 }],
    ["a negative cadence", { heartbeatMinutes: -5 }],
    [
      "fields a hand-built record leaves out",
      { lastHeartbeatAt: undefined, heartbeatMinutes: undefined },
    ],
  ])("has no late flag with %s", (_, overrides) => {
    expect(raws(record(overrides), HEARTBEAT_MS + minutes(500))).toEqual([]);
  });

  it("does not flag a heartbeat that is in the future", () => {
    expect(raws(record(), HEARTBEAT_MS - minutes(500))).toEqual([]);
  });

  it("flags a degraded pair with its reason", () => {
    const pair = record({ state: "degraded", stateReason: "supervisor_gone" });
    expect(derivePairFlags(pair, HEARTBEAT_MS)).toEqual([
      { kind: "other", raw: "pair-degraded-supervisor_gone" },
    ]);
  });

  it.each([
    ["no reason", null],
    ["a reason on a running pair", "settled"],
  ])("does not flag a degraded state from %s", (_, stateReason) => {
    const state = stateReason === null ? "degraded" : "running";
    expect(raws(record({ state, stateReason }), HEARTBEAT_MS)).toEqual([]);
  });

  it("does not flag a reason on a pair in another state", () => {
    for (const state of ["maintenance", "closing", "closed"] as const) {
      expect(raws(record({ state, stateReason: "settled" }), HEARTBEAT_MS)).toEqual([]);
    }
  });
});

describe("nextPairFlagChangeMs", () => {
  const HEARTBEAT = "2026-11-28T20:00:00.000Z";
  const HEARTBEAT_MS = Date.parse(HEARTBEAT);
  const running = (overrides: Partial<PairRecord> = {}) =>
    ({
      state: "running",
      lastHeartbeatAt: HEARTBEAT,
      heartbeatMinutes: 30,
      ...overrides,
    }) as PairRecord;

  it("is one millisecond past twice the cadence while the heartbeat is on time", () => {
    expect(nextPairFlagChangeMs(running(), HEARTBEAT_MS + 1_000)).toBe(
      HEARTBEAT_MS + 60 * 60_000 + 1,
    );
  });

  it("is null once the heartbeat is late, since the flag no longer changes", () => {
    expect(nextPairFlagChangeMs(running(), HEARTBEAT_MS + 61 * 60_000 + 5_000)).toBeNull();
  });

  it("is the first late millisecond when asked exactly at the threshold", () => {
    expect(nextPairFlagChangeMs(running(), HEARTBEAT_MS + 60 * 60_000)).toBe(
      HEARTBEAT_MS + 60 * 60_000 + 1,
    );
  });

  it.each([
    ["a degraded pair", { state: "degraded" }],
    ["a closed pair", { state: "closed" }],
    ["a pair with no heartbeat", { lastHeartbeatAt: null }],
    ["a pair with no cadence", { heartbeatMinutes: null }],
  ] as const)("is null for %s", (_, overrides) => {
    expect(nextPairFlagChangeMs(running(overrides), HEARTBEAT_MS + 1_000)).toBeNull();
  });
});

it.each([
  ["needs-person-1", "needs-person"],
  ["needs-person-12", "needs-person"],
  ["driver-waiting-5m", "driver-waiting"],
  ["status-stale-4404m", "status-stale"],
  ["heartbeat-late", "heartbeat-late"],
  ["heartbeat-late-31m", "heartbeat-late"],
  ["spend-near-ceiling", "spend-near-ceiling"],
  ["run-done", "run-done"],
  ["arm-missing", "arm-missing"],
  ["watch-missing", "watch-missing"],
  ["needs-person", "other"],
  ["memory-low", "other"],
  ["", "other"],
] as const)("classifyFlag(%j) is %s", (raw, kind) => {
  expect(classifyFlag(raw)).toBe(kind);
});

describe("parseLastCheckIn", () => {
  const checkins = [
    "# Check-ins",
    "",
    "- 2026-11-28T19:44:45Z inc195 watch acked on cron 13e8091d.",
    "- 2026-11-28T19:49:47Z inc196 startup: armed cron 27f684dd.",
    "- 2026-11-28T20:10:25Z hb inc196: status-stale-4403m + run-done only.",
    "",
  ].join("\n");

  it("returns the last check-in line of a multi-line file", () => {
    expect(parseLastCheckIn(checkins)).toEqual({
      at: "2026-11-28T20:10:25.000Z",
      text: "hb inc196: status-stale-4403m + run-done only.",
    });
  });

  it("skips trailing lines that are not check-ins", () => {
    expect(
      parseLastCheckIn(
        `${checkins}  continued note without a timestamp\n- not-a-time text\n- 2026-13-45T99:99:99Z bad\r\n`,
      ),
    ).toEqual({
      at: "2026-11-28T20:10:25.000Z",
      text: "hb inc196: status-stale-4403m + run-done only.",
    });
  });

  it("reads CRLF line endings and a timezone offset", () => {
    expect(parseLastCheckIn("- 2026-11-28T21:00:00+01:00 offset entry\r\n")).toEqual({
      at: "2026-11-28T20:00:00.000Z",
      text: "offset entry",
    });
  });

  it.each([
    ["an empty file", ""],
    ["only a heading", "# Check-ins\n\n"],
    ["a timestamp with no text", "- 2026-11-28T20:10:25Z \n"],
  ])("returns null for %s", (_, tail) => {
    expect(parseLastCheckIn(tail)).toBeNull();
  });
});
