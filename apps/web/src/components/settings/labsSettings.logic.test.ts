import { describe, expect, it } from "vite-plus/test";

import { formatWorkflowsMixedStatus } from "./labsSettings.logic";

describe("mixed workflow setting status", () => {
  it("shows each selected environment's value", () => {
    expect(
      formatWorkflowsMixedStatus(
        [
          { label: "Laptop", enabled: true },
          { label: "Server", enabled: false },
        ],
        (enabled, label) => `${enabled ? "On" : "Off"} for ${label}`,
      ),
    ).toBe("On for Laptop · Off for Server");
  });
});
