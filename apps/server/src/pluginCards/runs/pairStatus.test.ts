import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  classifyFlag,
  decodePairDigest,
  decodePairStatus,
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

describe("decodePairDigest", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("classifies each digest flag and keeps dp's raw string", () =>
      Effect.gen(function* () {
        expect(decodePairDigest(yield* fixture("pair-digest.json"))).toEqual({
          kind: "ok",
          value: {
            flags: [
              { kind: "needs-person", raw: "needs-person-1" },
              { kind: "spend-near-ceiling", raw: "spend-near-ceiling" },
              { kind: "status-stale", raw: "status-stale-12m" },
            ],
            state: "running",
          },
        });
      }),
    );
  });

  it("reads null flags as none", () => {
    expect(
      decodePairDigest(JSON.stringify({ v: 1, type: "pair-digest", flags: null, state: "closed" })),
    ).toEqual({ kind: "ok", value: { flags: [], state: "closed" } });
  });

  it.each([
    ["the wrong type", { v: 1, type: "pair-status", flags: [], state: "running" }],
    ["version 2", { v: 2, type: "pair-digest", flags: [], state: "running" }],
  ])("reports %s as incompatible", (_, payload) => {
    expect(decodePairDigest(JSON.stringify(payload)).kind).toBe("incompatible");
  });
});

it.each([
  ["needs-person-1", "needs-person"],
  ["needs-person-12", "needs-person"],
  ["driver-waiting-5m", "driver-waiting"],
  ["status-stale-4404m", "status-stale"],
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
