import { expect, it } from "vite-plus/test";

import { addModelTokens, type ModelTokenLedger, turnModelUsage } from "./modelTokenUsage.ts";

const step = { inputTokens: 10, cachedInputTokens: 4, outputTokens: 1 };

it("splits a turn by model only when the split is needed and complete", () => {
  const ledger: ModelTokenLedger = new Map();
  addModelTokens(ledger, "a", step);
  addModelTokens(ledger, "a", step);
  expect(turnModelUsage(ledger, false)).toEqual({});
  const a = { model: "a", inputTokens: 20, cachedInputTokens: 8, outputTokens: 2 };
  expect(turnModelUsage(ledger, true)).toEqual({ modelUsage: [a] });
  addModelTokens(ledger, "b", step);
  expect(turnModelUsage(ledger, false)).toEqual({ modelUsage: [a, { model: "b", ...step }] });
  addModelTokens(ledger, undefined, step);
  expect(turnModelUsage(ledger, true)).toEqual({});
});
