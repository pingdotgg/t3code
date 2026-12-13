import { describe, expect, it } from "vite-plus/test";

import { connectionRetryLabel } from "./floating-working-status";

describe("connectionRetryLabel", () => {
  const retrying = { connectionError: null, connectionState: "reconnecting" as const };

  it("names an update restart and the database step the host reports", () => {
    expect(connectionRetryLabel(retrying)).toBe("Reconnecting…");
    expect(connectionRetryLabel({ ...retrying, serverUpdating: true })).toBe(
      "Restarting and reconnecting…",
    );
    expect(
      connectionRetryLabel({
        ...retrying,
        serverUpdating: true,
        migration: { current: 3, total: 5 },
      }),
    ).toBe("Upgrading database (3 of 5)");
  });

  it("says nothing about an update while the host still answers", () => {
    expect(
      connectionRetryLabel({
        connectionError: null,
        connectionState: "connected",
        serverUpdating: true,
      }),
    ).toBeNull();
  });
});
