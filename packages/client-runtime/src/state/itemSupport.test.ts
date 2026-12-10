import { describe, expect, it } from "vite-plus/test";

import { answeringModelOverride, type V2ItemSupport } from "./itemSupport.ts";

function support(selected: string | undefined, executed: string | undefined) {
  return {
    run: selected === undefined ? null : { modelSelection: { model: selected } },
    providerTurn: executed === undefined ? null : { model: executed },
  } as unknown as Pick<V2ItemSupport, "run" | "providerTurn">;
}

describe("answeringModelOverride", () => {
  it("names the model that answered when it is a different model", () => {
    expect(answeringModelOverride(support("claude-opus-5-5", "claude-haiku-5-5"))).toBe(
      "claude-haiku-5-5",
    );
  });

  it.each([
    ["the same slug", "claude-opus-5-5", "claude-opus-5-5"],
    ["a different case", "Claude-Opus-5-5", "claude-opus-5-5"],
    ["a dated id", "claude-opus-5-5", "claude-opus-5-5-20251101"],
    ["a context tag", "claude-opus-5-5", "claude-opus-5-5[1m]"],
    ["an effort suffix", "claude-opus-5-5-medium", "claude-opus-5-5"],
  ])("stays quiet for %s", (_name, selected, executed) => {
    expect(answeringModelOverride(support(selected, executed))).toBeNull();
  });

  it("stays quiet until both models are known", () => {
    expect(answeringModelOverride(support(undefined, "claude-haiku-5-5"))).toBeNull();
    expect(answeringModelOverride(support("claude-opus-5-5", undefined))).toBeNull();
  });
});
