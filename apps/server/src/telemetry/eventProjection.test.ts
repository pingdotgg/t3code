import { describe, expect, it } from "vitest";
import { projectEvent } from "./eventProjection.ts";

describe("projectEvent chatgpt.auth", () => {
  it("keeps callbackMode on chatgpt.auth.started and chatgpt.auth.completed", () => {
    for (const event of ["chatgpt.auth.started", "chatgpt.auth.completed"] as const) {
      for (const callbackMode of ["server", "client"] as const) {
        const projected = projectEvent("minimal", event, {
          flow: "direct",
          intent: "default",
          callbackMode,
        });
        expect(projected?.properties.callbackMode).toBe(callbackMode);
      }
    }
  });

  it("drops invalid callbackMode values", () => {
    const projected = projectEvent("minimal", "chatgpt.auth.started", {
      flow: "direct",
      intent: "default",
      callbackMode: "other",
    });
    expect(projected?.properties.callbackMode).toBeUndefined();
  });
});
