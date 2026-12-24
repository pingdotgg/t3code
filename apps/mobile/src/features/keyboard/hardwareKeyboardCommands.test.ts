import { describe, expect, it } from "vite-plus/test";

import { nextEnvironmentId } from "./hardwareKeyboardCommands";

const machine = (environmentId: string, unavailableReason: string | null = null) => ({
  environmentId,
  unavailableReason,
});

describe("nextEnvironmentId", () => {
  it("skips a machine that cannot be picked", () => {
    const machines = [machine("a"), machine("b", "blocked"), machine("c")];
    expect(nextEnvironmentId(machines, "a")).toBe("c");
    expect(nextEnvironmentId(machines, "c")).toBe("a");
    expect(nextEnvironmentId(machines, "b")).toBe("c");
  });

  it("has no next machine when every other one cannot be picked", () => {
    expect(nextEnvironmentId([machine("a"), machine("b", "blocked")], "a")).toBeNull();
  });
});
