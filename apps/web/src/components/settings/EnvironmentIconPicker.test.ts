import type { ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  environmentColorPatch,
  resolveEnvironmentIconPickerLock,
  supportsEnvironmentColor,
} from "./EnvironmentIconPicker";

const config = { environment: { capabilities: {} } } as unknown as ServerConfig;

describe("resolveEnvironmentIconPickerLock", () => {
  it("waits for a settings grant before allowing changes", () => {
    expect(
      resolveEnvironmentIconPickerLock({ serverConfig: config, operateAccess: "pending" }),
    ).toMatch(/cannot change/);
    expect(
      resolveEnvironmentIconPickerLock({ serverConfig: config, operateAccess: "granted" }),
    ).toBeNull();
  });
});

describe("environment color picker", () => {
  it("hides on servers without the color capability", () => {
    expect(supportsEnvironmentColor(config)).toBe(false);
    expect(supportsEnvironmentColor(null)).toBe(false);
    const capable = {
      environment: { capabilities: { environmentColor: true } },
    } as unknown as ServerConfig;
    expect(supportsEnvironmentColor(capable)).toBe(true);
  });

  it("clears the color for Default and rejects values that are not hex colors", () => {
    expect(environmentColorPatch("default")).toEqual({ environmentColor: null });
    expect(environmentColorPatch("#ea580c")).toEqual({ environmentColor: "#ea580c" });
    expect(environmentColorPatch("orange")).toBeNull();
  });
});
