import { describe, expect, it } from "@effect/vitest";

import { validateSandboxName } from "./controlPlane.ts";
import {
  SANDBOX_NAME_ADJECTIVES,
  SANDBOX_NAME_ANIMALS,
  displaySandboxName,
  generateSandboxName,
  sandboxNameInRunes,
} from "./sandboxNames.ts";

const everyPair = SANDBOX_NAME_ADJECTIVES.flatMap((adjective) =>
  SANDBOX_NAME_ANIMALS.map((animal) => `${adjective}-${animal}`),
);

describe("sandbox names", () => {
  it("makes valid names that no sandbox has yet", () => {
    const first = generateSandboxName("deadbeef-0000");
    expect(validateSandboxName(first)).toBe(first);
    expect(generateSandboxName("deadbeef-0000", new Set([first]))).not.toBe(first);
    expect(everyPair.every((name) => validateSandboxName(name) === name)).toBe(true);
  });

  it("uses adjective-animal by default and keeps Norse seeds stable", () => {
    expect(generateSandboxName("0")).toBe("quiet-otter");
    expect(generateSandboxName("0", new Set(), "norse")).toBe("grim-wulf");
    expect(generateSandboxName("0", new Set(), "color-noun")).toBe("amber-comet");
    expect(generateSandboxName("0", new Set(["amber-comet"]), "color-noun")).toBe("amber-bay");
  });

  it("numbers a name once every pair is taken", () => {
    const name = generateSandboxName("00000000", new Set(everyPair), "norse");
    expect(name).toBe(`${everyPair[0]}-2`);
  });

  it("shows each generated name as distinct runes", () => {
    expect(sandboxNameInRunes("grim-wulf")).toBe("ᚷᚱᛁᛗ᛫ᚹᚢᛚᚠ");
    expect(sandboxNameInRunes("pr-123")).toBe("ᛈᚱ᛫123");
    expect(new Set(everyPair.map(sandboxNameInRunes)).size).toBe(everyPair.length);
    expect(displaySandboxName("grim-wulf", "latin")).toBe("grim-wulf");
  });
});
