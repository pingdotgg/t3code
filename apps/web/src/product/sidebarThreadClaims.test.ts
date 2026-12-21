import { describe, expect, it } from "vite-plus/test";

import { claimedSidebarThreadKeys, claimSidebarThreads } from "./sidebarThreadClaims";

describe("sidebar thread claims", () => {
  it("hides claimed threads while their section is mounted and returns them after", () => {
    const releaseLocal = claimSidebarThreads("studios:local", ["local:studio-chat"]);
    const releaseRemote = claimSidebarThreads("studios:remote", ["remote:studio-chat"]);
    expect([...claimedSidebarThreadKeys()].toSorted()).toEqual([
      "local:studio-chat",
      "remote:studio-chat",
    ]);

    releaseLocal();
    expect([...claimedSidebarThreadKeys()]).toEqual(["remote:studio-chat"]);
    releaseRemote();
    expect(claimedSidebarThreadKeys().size).toBe(0);
  });

  it("returns a removed chat when the section claims its new list", () => {
    const releaseOld = claimSidebarThreads("studios:local", ["local:kept", "local:removed"]);
    const releaseNew = claimSidebarThreads("studios:local", ["local:kept"]);
    expect([...claimedSidebarThreadKeys()]).toEqual(["local:kept"]);

    // An effect cleanup that runs after the newer claim must not drop it.
    releaseOld();
    expect([...claimedSidebarThreadKeys()]).toEqual(["local:kept"]);
    releaseNew();
    expect(claimedSidebarThreadKeys().size).toBe(0);
  });

  it("keeps the same snapshot when a claim does not change the set", () => {
    const release = claimSidebarThreads("studios:local", ["local:studio-chat"]);
    const before = claimedSidebarThreadKeys();
    const again = claimSidebarThreads("studios:local", ["local:studio-chat"]);
    expect(claimedSidebarThreadKeys()).toBe(before);
    release();
    again();
    expect(claimedSidebarThreadKeys().size).toBe(0);
  });
});
