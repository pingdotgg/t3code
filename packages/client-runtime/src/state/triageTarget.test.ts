import { describe, expect, it } from "vite-plus/test";

import { pickTriageEnvironment } from "./triageTarget.ts";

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
});
