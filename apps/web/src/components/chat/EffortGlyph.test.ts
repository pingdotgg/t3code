import { describe, expect, it } from "vite-plus/test";

import { resolveEffortGlyph } from "./EffortGlyph";

const descriptor = (ids: ReadonlyArray<string>, promptInjectedValues?: ReadonlyArray<string>) => ({
  id: "effort",
  label: "Reasoning",
  type: "select" as const,
  options: ids.map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1) })),
  ...(promptInjectedValues ? { promptInjectedValues } : {}),
});

describe("resolveEffortGlyph", () => {
  const claude = descriptor(
    ["low", "medium", "high", "xhigh", "max", "ultracode", "ultrathink"],
    ["ultrathink"],
  );

  const codex = descriptor(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

  it("fills bars up to the current level and leaves max and workflow levels off the scale", () => {
    for (const model of [claude, codex]) {
      expect(resolveEffortGlyph(model, "xhigh")).toEqual({
        count: 4,
        filled: 4,
        special: null,
        label: "Xhigh",
      });
    }
  });

  it("keeps OpenCode's Default off the bar scale", () => {
    const opencode = descriptor(["t3:default", "low", "medium", "high"]);
    expect(resolveEffortGlyph(opencode, "t3:default")).toMatchObject({
      count: 3,
      special: "T3:default",
    });
    expect(resolveEffortGlyph(opencode, "low")).toMatchObject({ count: 3, filled: 1 });
  });
});
