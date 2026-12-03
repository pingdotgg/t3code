import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeTraitControl,
  MAX_PRIMARY_TRAIT_CONTROLS,
  planTraitControlLayout,
  type BooleanTraitDescriptor,
  type SelectTraitDescriptor,
} from "./composerFooterLayout";

const select = (id: string, label = id): SelectTraitDescriptor => ({
  id,
  label,
  type: "select",
  options: [
    { id: "plan", label: "Plan" },
    { id: "build", label: "Build" },
  ],
});

const toggle = (id: string): BooleanTraitDescriptor => ({
  id,
  label: id,
  type: "boolean",
  currentValue: false,
});

describe("planTraitControlLayout", () => {
  it("gives every descriptor up to the limit its own control", () => {
    const selects = [select("variant", "Reasoning"), select("agent", "Agent")];
    const layout = planTraitControlLayout(selects, []);
    expect(layout.primary).toEqual(selects);
    expect(layout.overflowSelects).toEqual([]);
    expect(layout.showOverflow).toBe(false);
  });

  it("keeps only the first two selects visible and overflows the rest", () => {
    const selects = [select("variant"), select("agent"), select("speed"), select("contextWindow")];
    const layout = planTraitControlLayout(selects, []);
    expect(layout.primary).toEqual(selects.slice(0, MAX_PRIMARY_TRAIT_CONTROLS));
    expect(layout.overflowSelects).toEqual(selects.slice(MAX_PRIMARY_TRAIT_CONTROLS));
    expect(layout.showOverflow).toBe(true);
  });

  it("routes boolean traits through the overflow menu", () => {
    const selects = [select("variant"), select("agent")];
    const toggles = [toggle("fastMode"), toggle("thinking")];
    const layout = planTraitControlLayout(selects, toggles);
    expect(layout.primary).toEqual(selects);
    expect(layout.overflowToggles).toEqual(toggles);
    expect(layout.showOverflow).toBe(true);
  });

  it("shows just the overflow menu when there are no selects", () => {
    const layout = planTraitControlLayout([], [toggle("thinking")]);
    expect(layout.primary).toEqual([]);
    expect(layout.showOverflow).toBe(true);
  });

  it("does not mutate the descriptors it is given", () => {
    const selects = [select("variant"), select("agent"), select("speed")];
    const before = selects.map((descriptor) => ({ ...descriptor }));
    planTraitControlLayout(selects, []);
    expect(selects).toEqual(before);
  });

  it("falls back to the default limit for an invalid maximum", () => {
    const selects = [select("a"), select("b"), select("c")];
    expect(planTraitControlLayout(selects, [], 0).primary).toHaveLength(2);
    expect(planTraitControlLayout(selects, [], Number.NaN).primary).toHaveLength(2);
  });
});

describe("describeTraitControl", () => {
  const agent: ProviderOptionDescriptor = {
    id: "agent",
    label: "Agent",
    type: "select",
    options: [
      { id: "build", label: "Build" },
      { id: "plan", label: "Plan" },
    ],
  };

  it("names a distinct chip after its normalized value and raw descriptor", () => {
    expect(describeTraitControl(agent as SelectTraitDescriptor, "Build")).toEqual({
      descriptorLabel: "Mode",
      valueLabel: "Edit",
      ariaLabel: "Mode: Edit",
    });
  });

  it("falls back to the descriptor label when there is no current value", () => {
    expect(describeTraitControl(agent as SelectTraitDescriptor, undefined)).toEqual({
      descriptorLabel: "Mode",
      valueLabel: "Mode",
      ariaLabel: "Mode: Mode",
    });
  });
});
