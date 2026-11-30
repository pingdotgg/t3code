import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { KinCacheDailyResult } from "./kinHostCare.ts";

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
