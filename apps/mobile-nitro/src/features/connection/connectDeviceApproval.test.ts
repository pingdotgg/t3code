import { describe, expect, it } from "@effect/vitest";

import { createApprovalPromptQueue, describeConnectDevice } from "./connectDeviceApproval.ts";

describe("connectDeviceApproval", () => {
  it("describes devices using label, browser+os, or fallback", () => {
    expect(describeConnectDevice({ deviceType: "tablet", label: "iPad Pro" })).toBe("iPad Pro");
    expect(describeConnectDevice({ deviceType: "mobile", browser: "Safari", os: "iOS" })).toBe(
      "Safari on iOS",
    );
    expect(describeConnectDevice({ deviceType: "desktop", os: "macOS" })).toBe("macOS");
    expect(describeConnectDevice(undefined)).toBe("A new device");
  });

  it("queues prompts one at a time and handles retry, later, and drop", () => {
    const presented: string[] = [];
    const answers: Array<(outcome: "done" | "retry" | "later") => void> = [];
    const queue = createApprovalPromptQueue<{ readonly pairingLinkId: string }>(
      (prompt, answer) => {
        presented.push(prompt.pairingLinkId);
        answers.push(answer);
      },
    );

    queue.offer([{ pairingLinkId: "a" }, { pairingLinkId: "b" }]);
    expect(presented).toEqual(["a"]);

    // Retry re-shows "a" immediately.
    answers.shift()!("retry");
    expect(presented).toEqual(["a", "a"]);

    // Done advances to "b".
    answers.shift()!("done");
    expect(presented).toEqual(["a", "a", "b"]);

    // Later defers "b" until the next offer.
    answers.shift()!("later");
    expect(presented).toEqual(["a", "a", "b"]);

    queue.offer([]);
    expect(presented).toEqual(["a", "a", "b", "b"]);

    // Dropping the active prompt forgets it so it can be offered again later.
    queue.drop((p) => p.pairingLinkId === "b");
    answers.shift()!("later");
    expect(queue.known.has("b")).toBe(false);
  });
});
