import { describe, expect, it } from "vite-plus/test";

import { pickTriageEnvironment } from "./triageTarget";

describe("pickTriageEnvironment", () => {
  it("skips a primary machine whose server lacks triage", () => {
    expect(
      pickTriageEnvironment({
        onScreen: null,
        primary: "old-primary",
        connected: ["old-primary", "new-remote"],
        supportsTriage: (environmentId) => environmentId === "new-remote",
      }),
    ).toBe("new-remote");
  });

  it("skips a disconnected primary machine with cached triage support", () => {
    expect(
      pickTriageEnvironment({
        onScreen: null,
        primary: "offline-primary",
        connected: ["remote"],
        supportsTriage: () => true,
      }),
    ).toBe("remote");
  });

  it("keeps the on-screen machine even when it is disconnected", () => {
    expect(
      pickTriageEnvironment({
        onScreen: "offline-primary",
        primary: "offline-primary",
        connected: ["remote"],
        supportsTriage: () => true,
      }),
    ).toBe("offline-primary");
  });
});
