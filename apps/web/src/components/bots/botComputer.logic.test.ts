import { BOT_COMPUTER_SCREEN_CLOSE, type BotComputerRights } from "@t3tools/contracts/botComputers";
import { describe, expect, it } from "vite-plus/test";

import {
  availableComputerActions,
  controlHolder,
  heldLeaseStillValid,
  parseScreenHello,
  safePrUrl,
  screenCloseOutcome,
  screenUrl,
} from "./botComputer.logic";

const owner: BotComputerRights = {
  watch: true,
  control: true,
  setAccess: true,
  make: true,
  rebuildOrDelete: false,
};
const admin: BotComputerRights = { ...owner, rebuildOrDelete: true };
const lease = {
  leaseId: "l1",
  generation: 2,
  holderPersonId: "p1",
  holderName: "Ann",
  privateSetupMode: false,
  until: 1,
};

describe("availableComputerActions", () => {
  it("offers the next lifecycle step and keeps disk-destroying actions for admins", () => {
    expect(availableComputerActions("none", owner)).toEqual(["make"]);
    expect(availableComputerActions("awake", owner)).toEqual(["sleep", "restart"]);
    expect(availableComputerActions("unreachable", admin)).toEqual([
      "wake",
      "restart",
      "rebuild",
      "delete",
    ]);
    expect(availableComputerActions("cleanup_failed", admin)).toEqual(["retryCleanup", "delete"]);
    expect(availableComputerActions("deleting", admin)).toEqual([]);
  });
});

describe("control lease", () => {
  it("is yours only while the key you hold matches TruSphere's", () => {
    expect(controlHolder(null, null)).toEqual({ kind: "bot" });
    expect(controlHolder(lease, { leaseId: "l1", generation: 2 })).toEqual({
      kind: "you",
      privateSetup: false,
    });
    // An admin takeover bumps the generation: the old holder must stop sending input.
    expect(controlHolder({ ...lease, generation: 3, holderName: "Admin" }, null)).toEqual({
      kind: "person",
      name: "Admin",
      privateSetup: false,
    });
    expect(heldLeaseStillValid({ ...lease, generation: 3 }, { leaseId: "l1", generation: 2 })).toBe(
      false,
    );
    expect(heldLeaseStillValid(null, { leaseId: "l1", generation: 2 })).toBe(false);
  });
});

describe("screen socket", () => {
  it("backs off on interruptions, rechecks rights when a lease ends, and stops otherwise", () => {
    expect(screenCloseOutcome(BOT_COMPUTER_SCREEN_CLOSE.streamInterrupted, 2)).toEqual({
      reason: "interrupted",
      next: "backoff",
      delayMs: 4_000,
    });
    expect(screenCloseOutcome(BOT_COMPUTER_SCREEN_CLOSE.streamInterrupted, 5).next).toBe("stop");
    expect(screenCloseOutcome(BOT_COMPUTER_SCREEN_CLOSE.leaseEnded, 0).next).toBe(
      "recheckThenView",
    );
    expect(screenCloseOutcome(BOT_COMPUTER_SCREEN_CLOSE.privateSetup, 0)).toEqual({
      reason: "privateSetup",
      next: "stop",
      delayMs: 0,
    });
  });

  it("builds view and control URLs on the matching ws scheme", () => {
    expect(screenUrl("https://ts.example", "b 1", null)).toBe(
      "wss://ts.example/api/v1/bots/b%201/computer/screen?mode=view",
    );
    expect(screenUrl("http://localhost:3000", "b1", { leaseId: "l1", generation: 4 })).toBe(
      "ws://localhost:3000/api/v1/bots/b1/computer/screen?mode=control&leaseId=l1&generation=4",
    );
  });

  it("accepts only a hello text frame as the first message", () => {
    const hello = { type: "hello", mode: "view", viewOnly: true, lease: null, blanked: false };
    expect(parseScreenHello(JSON.stringify(hello))).toEqual(hello);
    expect(parseScreenHello("RFB 003.008\n")).toBeNull();
    expect(parseScreenHello(new ArrayBuffer(4))).toBeNull();
  });
});

describe("safePrUrl", () => {
  it("links only https pull requests", () => {
    expect(safePrUrl("https://github.com/o/r/pull/1")).toBe("https://github.com/o/r/pull/1");
    expect(safePrUrl("javascript:alert(1)")).toBeNull();
    expect(safePrUrl(null)).toBeNull();
  });
});
