import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import { canRenderForkButton } from "./forkButton.logic.ts";

const runId = RunId.make("run-fork");

describe("canRenderForkButton", () => {
  it("hides readable responses when orchestration operation scope is absent", () => {
    expect(canRenderForkButton({ canOperate: false, canFork: true, runId })).toBe(false);
  });

  it("preserves capability and run-id checks", () => {
    expect(canRenderForkButton({ canOperate: true, canFork: true, runId })).toBe(true);
    expect(canRenderForkButton({ canOperate: true, canFork: false, runId })).toBe(false);
    expect(canRenderForkButton({ canOperate: true, canFork: true, runId: null })).toBe(false);
  });
});
