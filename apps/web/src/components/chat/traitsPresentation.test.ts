import type { SelectProviderOptionDescriptor } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isModeTraitDescriptor,
  presentCurrentValueLabel,
  presentDescriptorLabel,
  presentOptionLabel,
  resolveModeTaxonomy,
} from "./traitsPresentation";

const modeDescriptor: SelectProviderOptionDescriptor = {
  id: "mode",
  label: "Session Mode",
  type: "select",
  role: "mode",
  currentValue: "bypass",
  options: [
    { id: "plan", label: "Plan" },
    { id: "code", label: "Code" },
    { id: "guarded", label: "Guarded" },
    { id: "bypass", label: "Bypass Permissions" },
  ],
};

const agentDescriptor: SelectProviderOptionDescriptor = {
  id: "agent",
  label: "Agent",
  type: "select",
  currentValue: "build",
  options: [
    { id: "build", label: "Build", isDefault: true },
    { id: "plan", label: "Plan" },
  ],
};

const reasoningDescriptor: SelectProviderOptionDescriptor = {
  id: "variant",
  label: "Reasoning",
  type: "select",
  currentValue: "max",
  options: [
    { id: "low", label: "Low" },
    { id: "max", label: "Max" },
  ],
};

describe("resolveModeTaxonomy", () => {
  it("maps provider mode vocabularies onto the four readable labels", () => {
    expect(resolveModeTaxonomy({ id: "plan", label: "Plan" })).toBe("Plan");
    expect(resolveModeTaxonomy({ id: "build", label: "Build" })).toBe("Edit");
    expect(resolveModeTaxonomy({ id: "accept-edits", label: "Accept Edits" })).toBe("Edit");
    expect(resolveModeTaxonomy({ id: "yolo", label: "YOLO" })).toBe("Autonomous");
    expect(resolveModeTaxonomy({ id: "bypass", label: "Bypass Permissions" })).toBe("Autonomous");
    expect(resolveModeTaxonomy({ id: "guarded", label: "Guarded" })).toBe("Guarded");
    expect(resolveModeTaxonomy({ id: "ask", label: "Ask" })).toBe("Guarded");
  });

  it("falls back to the human label when the raw value is not a mode", () => {
    expect(resolveModeTaxonomy({ id: "max", label: "Max" })).toBeNull();
    expect(resolveModeTaxonomy({ id: "explore", label: "Explore" })).toBeNull();
  });
});

describe("isModeTraitDescriptor", () => {
  it("recognizes role, well-known ids, and all-mode option sets", () => {
    expect(isModeTraitDescriptor(modeDescriptor)).toBe(true);
    expect(isModeTraitDescriptor(agentDescriptor)).toBe(true);
    expect(
      isModeTraitDescriptor({
        id: "session_mode",
        label: "Mode",
        type: "select",
        options: [
          { id: "plan", label: "Plan" },
          { id: "yolo", label: "YOLO" },
        ],
      }),
    ).toBe(true);
  });

  it("leaves reasoning and speed selects alone", () => {
    expect(isModeTraitDescriptor(reasoningDescriptor)).toBe(false);
    expect(
      isModeTraitDescriptor({
        id: "serviceTier",
        label: "Service Tier",
        type: "select",
        options: [
          { id: "default", label: "Standard" },
          { id: "fast", label: "Fast" },
        ],
      }),
    ).toBe(false);
    expect(
      isModeTraitDescriptor({
        id: "auto_approve",
        label: "Auto-approve tools",
        type: "boolean",
        currentValue: false,
      }),
    ).toBe(false);
  });
});

describe("trait labels", () => {
  it("normalizes a mode option label but preserves the raw option value", () => {
    expect(presentOptionLabel(agentDescriptor.options[0]!, agentDescriptor)).toBe("Edit");
    expect(presentOptionLabel(modeDescriptor.options[3]!, modeDescriptor)).toBe("Autonomous");
    expect(agentDescriptor.options[0]!.id).toBe("build");
    expect(modeDescriptor.options[3]!.id).toBe("bypass");
  });

  it("normalizes the chip value through the descriptor's option catalog", () => {
    expect(presentCurrentValueLabel(agentDescriptor, "Build")).toBe("Edit");
    expect(presentCurrentValueLabel(modeDescriptor, "bypass")).toBe("Autonomous");
    expect(presentCurrentValueLabel(modeDescriptor, "Guarded")).toBe("Guarded");
    expect(presentCurrentValueLabel(modeDescriptor, "a custom agent")).toBe("a custom agent");
    expect(presentCurrentValueLabel(reasoningDescriptor, "Max")).toBe("Max");
    expect(presentCurrentValueLabel(reasoningDescriptor, null)).toBe("");
  });

  it("names every mode descriptor 'Mode' and leaves other labels intact", () => {
    expect(presentDescriptorLabel(modeDescriptor)).toBe("Mode");
    expect(presentDescriptorLabel(agentDescriptor)).toBe("Mode");
    expect(presentDescriptorLabel(reasoningDescriptor)).toBe("Reasoning");
  });
});
