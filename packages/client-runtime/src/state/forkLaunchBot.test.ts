import { describe, expect, it } from "vite-plus/test";

import { decideForkLaunchBot, forkLaunchBotHold } from "./forkBots.ts";

const waiting = {
  phase: "pending" as const,
  bootstrapped: true,
  catalogSettled: false,
  hasTarget: false,
};

describe("decideForkLaunchBot", () => {
  it("keeps waiting when shells look bootstrapped but the catalog is still empty", () => {
    expect(decideForkLaunchBot(waiting)).toBe("pending");
    expect(forkLaunchBotHold(waiting)).toBe(true);
  });

  it("opens once the catalog has settled and the chief thread is there", () => {
    const input = { ...waiting, catalogSettled: true, hasTarget: true };
    expect(decideForkLaunchBot(input)).toBe("opening");
    expect(forkLaunchBotHold(input)).toBe(true);
  });

  it("lets the index start a draft only after the catalog has settled without that thread", () => {
    const input = { ...waiting, catalogSettled: true };
    expect(decideForkLaunchBot(input)).toBe("done");
    expect(forkLaunchBotHold(input)).toBe(false);
  });
});
