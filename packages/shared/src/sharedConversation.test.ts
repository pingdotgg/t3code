import { expect, it, vi } from "vite-plus/test";

import { createSharedConversation } from "./sharedConversation.ts";

it("shares context without letting the peer invoke or select a runner", async () => {
  const first = vi.fn(async () => "first reply");
  const second = vi.fn(async () => "second reply");
  const alice = createSharedConversation("alice", first);
  const bob = createSharedConversation("bob", second);
  const turn = await alice.send("Review the footage");
  const incoming = { ...turn, author: "bob", providerSessionId: "private" };
  bob.receive("alice", incoming);
  expect(second).not.toHaveBeenCalled();
  alice.receive("bob", await bob.send("Pick a clip"));
  expect(second).toHaveBeenCalledWith("Pick a clip", [turn]);
  expect(first).toHaveBeenCalledTimes(1);
  expect(alice.history()).toEqual(bob.history());
});

it("keeps a failed local prompt private and never falls back to a peer", async () => {
  const offline = createSharedConversation("bob", () => Promise.reject(new Error("offline")));
  offline.receive("alice", { prompt: "Hello", reply: "Hi" });
  await expect(offline.send("Private draft")).rejects.toThrow("offline");
  expect(offline.history()).toHaveLength(1);
});
