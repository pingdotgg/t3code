import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { KinCacheDailyResult, kinTroubleWords } from "./kinHostCare.ts";

const at = (iso: string) => iso.slice(11, 16);
const since = "2026-11-30T10:00:00.000Z";

describe("kinTroubleWords for stopped mailboxes", () => {
  it.each([
    [
      0,
      "Dispatch stopped being read at 10:00. New mail there isn't reaching Avalon Flow; signing it in again usually fixes it.",
    ],
    [
      1,
      "Dispatch and 1 other mailbox stopped being read at 10:00. New mail there isn't reaching Avalon Flow; signing them in again usually fixes it.",
    ],
    [
      2,
      "Dispatch and 2 other mailboxes stopped being read at 10:00. New mail there isn't reaching Avalon Flow; signing them in again usually fixes it.",
    ],
  ])("names the first mailbox and %i others", (more, what) => {
    expect(
      kinTroubleWords(
        {
          cause: "connection",
          count: 0,
          agents: [],
          connection: { connectionId: "dispatch", name: "Dispatch", since, more },
        },
        at,
      ),
    ).toMatchObject({
      what,
      doing: null,
      actions: ["open_connection"],
      actionLabels: { open_connection: "Sign in again" },
    });
  });

  it("keeps the words and action for an existing agent-stopped connection", () => {
    expect(
      kinTroubleWords(
        {
          cause: "connection",
          count: 1,
          agents: [{ name: "Finance" }],
          connection: { connectionId: "dispatch", name: "Dispatch" },
        },
        at,
      ),
    ).toEqual({
      what: "Dispatch needs signing in again, and Finance needed it.",
      doing: null,
      actions: ["open_connection"],
    });
  });
});

const OldResult = KinCacheDailyResult.mapFields(
  ({ byWake: _byWake, otherRoads: _otherRoads, ...rest }) => rest,
);
const decode = Schema.decodeUnknownSync(KinCacheDailyResult);
const encode = Schema.encodeSync(KinCacheDailyResult);
const decodeOld = Schema.decodeSync(OldResult);
const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const oldResult = {
  localDate: "2026-11-28",
  turns: 0,
  turnsWithoutUsage: 0,
  tokens,
  readShare: null,
  carried: 0,
  fresh: 0,
  freshByReason: {},
  turnBudgetUnits: 0,
  turnCostUsd: 0,
  costPerTurnUsd: null,
  upkeep: { count: 0, failedOrWithoutUsage: 0, tokens, budgetUnits: 0, costUsd: 0, byKind: [] },
};
const breakdown = {
  byWake: [
    { kind: "unknown", turns: 0, carried: 0, fresh: 0, postedNothing: 0, tokens, costUsd: 0 },
  ],
  otherRoads: [{ kind: "helpers", threads: 0, tokens, costUsd: 0 }],
} as const;

it("an old result without the new fields still decodes", () => {
  expect(decode(oldResult)).toStrictEqual(oldResult);
  expect(decode({ ...oldResult, ...breakdown })).toStrictEqual({ ...oldResult, ...breakdown });
});

it("an old client decodes the new server's result with the old shape", () => {
  const wire = encode({ ...oldResult, ...breakdown });
  expect(wire).toMatchObject(breakdown);
  expect(decodeOld(wire)).toStrictEqual(oldResult);
});
